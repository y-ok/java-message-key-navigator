import "../../mocks/sourceDiagnostics";

describe("Kotlin 解析の初期化", () => {
  it("Java だけでは初期化せず、並行する Kotlin の検証と再走査で初期化を一度だけ行う", async () => {
    await jest.isolateModulesAsync(async () => {
      const kotlin = await import("../../../src/analysis/kotlin/KotlinIndex");
      const runtime = await import(
        "../../../src/analysis/kotlin/kotlinRuntime"
      );
      const initialize = jest.spyOn(kotlin, "initialize");
      const createIndex = jest.spyOn(runtime, "createKotlinIndex");
      const { prepareKotlin } = await import(
        "../../../src/workspace/sourceFiles"
      );
      const { ProjectFlow } = await import("../../../src/analysis/ProjectFlow");
      const flow = new ProjectFlow();
      try {
        flow.update("App.java", 'class App { void run() { log("JAVA"); } }');
        expect(initialize).not.toHaveBeenCalled();
        expect(createIndex).not.toHaveBeenCalled();

        await Promise.all([prepareKotlin(), prepareKotlin()]);
        const source =
          'fun show() = messageSource.getMessage("welcome", null, locale)';
        flow.update("App.kt", source);
        expect(flow.syntax(source, "App.kt").calls[0].key?.value).toBe(
          "welcome",
        );
        flow.update("Page.kt", source);
        expect(createIndex).toHaveBeenCalledTimes(1);
        flow.reset();
        await prepareKotlin();
        expect(flow.syntax(source, "Page.kt").calls[0].key?.value).toBe(
          "welcome",
        );
        expect(initialize).toHaveBeenCalledTimes(1);
        expect(createIndex).toHaveBeenCalledTimes(2);
      } finally {
        createIndex.mockRestore();
        initialize.mockRestore();
      }
    });
  });
});
