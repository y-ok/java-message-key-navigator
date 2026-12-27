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
import { javaFacts } from "../analysis/java/javaFlow";
import { constructorSlot, directTextType } from "../analysis/constructors";
import {
  lookup,
  parameter,
  textOutput,
  type ArgumentCount,
  type ConstructorFacts,
  type Edge,
} from "../analysis/model";

/**
 * Reads a class without loading it into a JVM. Straight-line forwarding
 * preserves known arguments and zero-argument attribute reads. A branch or
 * unsupported stack operation discards provenance instead of guessing.
 *
 * @param bytes Uncompressed class file.
 * @param facts Constructor overloads exported by this class.
 */
function classEdges(bytes: Uint8Array, facts: ConstructorFacts): Edge[] {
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
      const result = Type.getType(signature.slice(signature.indexOf(")") + 1));
      const simpleType = (type: Type) =>
        type.sort === Type.ARRAY
          ? "Array"
          : type.internalName.split("/").pop()!;
      if (result.sort === Type.ARRAY || result.sort === Type.OBJECT) {
        (facts.methods ??= []).push({
          target: owner + "#" + name,
          types: types.map(simpleType),
          result:
            result.sort === Type.ARRAY
              ? "Array"
              : result.internalName.replaceAll("/", "."),
        });
      }
      const ctor =
        name === "<init>" && types.length
          ? {
              owner,
              params: types.map((type) => ({
                name: "",
                type: simpleType(type),
              })),
            }
          : undefined;
      if (ctor) {
        (facts.constructors ??= []).push(ctor);
      }
      const arrays = new Map<string, ArgumentCount>();
      for (const [index, type] of types.entries()) {
        const slot = ctor
          ? constructorSlot(ctor, index)
          : parameter(owner, name, types.length, index);
        locals.set(local, slot);
        if (ctor && type.sort === Type.ARRAY) {
          arrays.set(slot, `param:${index}`);
        }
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
          let forwarded: ArgumentCount = "unknown";
          for (let i = count - 1; i >= 0; i--) {
            const origin = stack.pop();
            if (i === 1) {
              nullArray = origin === null;
              if (origin) {
                forwarded = arrays.get(origin) ?? "unknown";
              }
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
                    : [lookup, origin, forwarded],
                );
              } else {
                const destination =
                  method === "<init>" && directTextType.test(type)
                    ? textOutput
                    : parameter(type, method, count, i);
                edges.push([destination, origin]);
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

type LibraryMember = ConstructorFacts & {
  type: string;
  size: number;
  edges?: Edge[];
};

type LibraryDirectory = Map<string, LibraryMember>;

/**
 * Selects members in archive order, including implicit annotation handlers.
 * Replay the expansion limit even for cached members, since removing a type
 * can bring a later member within budget.
 *
 * @param file Local archive to read if any required summaries are missing.
 * @param types Qualified types referenced by the current sources.
 * @param directory Known Java members of an unchanged archive.
 */
async function selectMembers(
  file: string,
  types: Set<string>,
  directory?: LibraryDirectory,
) {
  const members = directory ?? new Map<string, LibraryMember>();
  const selected = new Map<string, LibraryMember>();
  const missing = new Set<string>();
  let remaining = 4 * 1024 * 1024;

  const select = (member: LibraryMember) => {
    if (
      !types.has(member.type) &&
      !/(Aspect|Interceptor|Advice)$/.test(member.type)
    ) {
      return false;
    }
    remaining -= member.size;
    if (remaining < 0) {
      return false;
    }
    selected.set(member.type, member);
    return !member.edges;
  };

  for (const [filename, member] of members) {
    if (select(member)) {
      missing.add(filename);
    }
  }
  if (!directory || missing.size) {
    const contents = unzipSync(await readFile(file), {
      filter({ name, originalSize }) {
        if (directory) {
          return missing.has(name);
        }
        if (!/\.(java|class)$/.test(name)) {
          return false;
        }
        const member = {
          type: name.slice(0, name.lastIndexOf(".")).replaceAll("/", "."),
          size: originalSize,
        };
        members.set(name, member);
        return select(member);
      },
    });
    for (const [filename, bytes] of Object.entries(contents)) {
      const member = members.get(filename)!;
      if (filename.endsWith(".java")) {
        const facts = javaFacts(Buffer.from(bytes).toString("utf8"));
        member.methods = facts.methods;
        member.constructors = facts.constructors;
        member.creations = facts.creations;
        member.edges = facts.edges;
      } else {
        member.edges = classEdges(bytes, member);
      }
    }
  }
  return { members, selected };
}

/**
 * Keeps a directory of Java members and their computed flow summaries.
 * Archive contents, bytecode and syntax trees are released after each read.
 */
export class LibraryIndex {
  private cache = new Map<
    string,
    {
      stamp: string;
      signature: string;
      members: LibraryDirectory;
      selected: Map<string, LibraryMember>;
    }
  >();

  /**
   * Inspects matching source entries first, with bytecode as a fallback.
   * Invalid or oversized dependencies must not interrupt Java validation.
   *
   * @param files Local archive paths obtained from the workspace.
   * @param types Qualified types used at message call sites.
   * @param facts Constructor facts for the selected classes.
   */
  async read(
    files: string[],
    types: Set<string>,
    facts: ConstructorFacts = {},
  ) {
    const edges = new Map<string, Edge[]>();
    const sources = files.map((file) =>
      file.replace(/(?:-sources)?\.jar$/, "-sources.jar"),
    );
    const signature = [...types].sort().join(",");
    for (const file of new Set([...sources, ...files])) {
      try {
        const info = await stat(file);
        if (info.size > 16 * 1024 * 1024) {
          continue;
        }
        const stamp = info.mtimeMs + ":" + info.ctimeMs + ":" + info.size;
        let item = this.cache.get(file);
        if (item?.stamp !== stamp || item.signature !== signature) {
          const directory = item?.stamp === stamp ? item.members : undefined;
          const result = await selectMembers(file, types, directory);
          item = { stamp, signature, ...result };
          this.cache.set(file, item);
        }
        for (const [name, member] of item.selected) {
          if (!edges.has(name)) {
            edges.set(name, member.edges!);
            if (member.methods) {
              (facts.methods ??= []).push(...member.methods);
            }
            if (member.constructors) {
              (facts.constructors ??= []).push(...member.constructors);
            }
            if (member.creations) {
              (facts.creations ??= []).push(...member.creations);
            }
          }
        }
      } catch {
        // A missing source archive, unreadable zip or unsupported class is optional.
      }
    }
    return [...edges.values()].flat();
  }
}
