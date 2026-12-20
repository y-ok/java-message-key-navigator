import {
  ClassReader,
  ClassVisitor,
  MethodVisitor,
  Opcodes,
  Type,
} from "@xmcl/asm";
import { unzipSync } from "fflate";
import { readFile, stat } from "node:fs/promises";
import * as vscode from "vscode";
import { javaFacts, lookup, parameter, type Edge } from "./javaFlow";

/**
 * Reads a class without loading it into a JVM. Straight-line forwarding
 * preserves known arguments and zero-argument attribute reads. A branch or
 * unsupported stack operation discards provenance instead of guessing.
 *
 * @param bytes Uncompressed class file.
 */
function classEdges(bytes: Uint8Array): Edge[] {
  const reader = new ClassReader(bytes);
  const owner = reader.getClassName().replaceAll("/", ".");
  const edges: Edge[] = [];
  const visitor = new (class extends ClassVisitor {
    visitMethod(access: number, name: string, signature: string) {
      // Keep an explicit null distinct from a value of unknown provenance.
      type Value = string | null | undefined;
      const locals = new Map<number, Value>();
      let local = access & Opcodes.ACC_STATIC ? 0 : 1;
      const types = Type.getArgumentTypes(signature);
      for (const [index, type] of types.entries()) {
        locals.set(local, parameter(owner, name, types.length, index));
        local += type.sort === Type.LONG || type.sort === Type.DOUBLE ? 2 : 1;
      }
      const stack: Value[] = [];
      return new (class extends MethodVisitor {
        visitVarInsn(op: number, slot: number) {
          if (op === Opcodes.ASTORE) {
            locals.set(slot, stack.pop());
          } else {
            stack.push(locals.get(slot));
          }
        }
        visitFieldInsn(op: number) {
          if (op === Opcodes.GETFIELD) {
            stack.pop();
          }
          stack.push(undefined);
        }
        visitInsn(op: number) {
          if (op <= Opcodes.DCONST_1) {
            stack.push(op === Opcodes.ACONST_NULL ? null : undefined);
          } else {
            stack.length = 0;
          }
        }
        visitLdcInsn() {
          stack.push(undefined);
        }
        visitIntInsn() {
          stack.push(undefined);
        }
        visitJumpInsn() {
          stack.length = 0;
          locals.clear();
        }
        visitInvokeDynamicInsn() {
          stack.length = 0;
        }
        visitMethodInsn(op: number, raw: string, method: string, desc: string) {
          const type = raw.replaceAll("/", ".");
          const count = Type.getArgumentTypes(desc).length;
          let nullArray = false;
          for (let i = count - 1; i >= 0; i--) {
            const origin = stack.pop();
            if (i === 1) {
              nullArray = origin === null;
            }
            if (origin) {
              const sink =
                type === "org.springframework.context.MessageSource" &&
                method === "getMessage" &&
                i === 0;
              if (sink) {
                edges.push(
                  nullArray && count >= 3
                    ? [lookup, origin]
                    : [lookup, origin, "unknown"],
                );
              } else {
                edges.push([parameter(type, method, count, i), origin]);
              }
            }
          }
          if (op !== Opcodes.INVOKESTATIC) {
            stack.pop();
          }
          if (!desc.endsWith("V")) {
            stack.push(count === 0 ? type + "#" + method : undefined);
          }
        }
      })(Opcodes.ASM5);
    }
  })(Opcodes.ASM5);
  reader.accept(visitor, [], ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
  return edges;
}

/**
 * Searches local jars and the classpath of an already active Java extension.
 * Does not start project imports, run builds, or fetch dependencies.
 *
 * @param uri Representative Java document in the project.
 */
export async function libraryPaths(uri: vscode.Uri) {
  const paths: string[] = [];
  try {
    const local = await vscode.workspace.findFiles(
      "**/*.jar",
      "**/{.git,node_modules,build,target,out,dist}/**",
    );
    paths.push(...local.map((file) => file.fsPath));
  } catch {
    // File search may be unavailable while a workspace is being opened.
  }
  if (vscode.extensions?.getExtension("redhat.java")?.isActive) {
    try {
      const result = await vscode.commands.executeCommand<{
        classpaths: string[];
      }>("java.project.getClasspaths", uri.toString());
      paths.push(...result!.classpaths.filter((file) => file.endsWith(".jar")));
    } catch {
      // The Java language server may still be initializing.
    }
  }
  return [...new Set(paths)];
}

/**
 * Caches only flow summaries. Archive contents, bytecode and syntax trees
 * are released after matching imported classes and their annotation handlers.
 */
export class LibraryIndex {
  private cache = new Map<
    string,
    { stamp: string; edges: Map<string, Edge[]> }
  >();

  /**
   * Inspects matching source entries first, with bytecode as a fallback.
   * Invalid or oversized dependencies must not interrupt Java validation.
   *
   * @param files Local archive paths obtained from the workspace.
   * @param types Qualified types used at message call sites.
   */
  async read(files: string[], types: Set<string>) {
    const edges = new Map<string, Edge[]>();
    const sources = files.map((file) =>
      file.replace(/(?:-sources)?\.jar$/, "-sources.jar"),
    );
    const selected = [...types].sort().join(",");
    for (const file of new Set([...sources, ...files])) {
      try {
        const info = await stat(file);
        if (info.size > 16 * 1024 * 1024) {
          continue;
        }
        const stamp = info.mtimeMs + ":" + info.size + ":" + selected;
        let item = this.cache.get(file);
        if (item?.stamp !== stamp) {
          const entries = new Map<string, Edge[]>();
          let remaining = 4 * 1024 * 1024;
          const contents = unzipSync(await readFile(file), {
            filter(entry) {
              const name = entry.name
                .replace(/\.(java|class)$/, "")
                .replaceAll("/", ".");
              if (
                !types.has(name) &&
                !/(Aspect|Interceptor|Advice)\.(java|class)$/.test(entry.name)
              ) {
                return false;
              }
              remaining -= entry.originalSize;
              return remaining >= 0;
            },
          });
          for (const [filename, bytes] of Object.entries(contents)) {
            const name = filename
              .replace(/\.(java|class)$/, "")
              .replaceAll("/", ".");
            const results = filename.endsWith(".java")
              ? javaFacts(Buffer.from(bytes).toString("utf8")).edges
              : classEdges(bytes);
            entries.set(name, results);
          }
          item = { stamp, edges: entries };
          this.cache.set(file, item);
        }
        for (const [name, links] of item.edges) {
          if (!edges.has(name)) {
            edges.set(name, links);
          }
        }
      } catch {
        // A missing source archive, unreadable zip or unsupported class is optional.
      }
    }
    return [...edges.values()].flat();
  }
}
