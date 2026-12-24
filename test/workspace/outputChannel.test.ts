import { strict as assert } from "assert";

jest.mock("vscode", () => {
  let fakeChannel: any;
  return {
    __esModule: true,
    __setFakeChannel: (chan: any) => {
      fakeChannel = chan;
    },
    window: {
      createOutputChannel: () => fakeChannel,
    },
  };
});

describe("initializeOutputChannel", () => {
  let messages: string[];
  let cleared: boolean;
  let stubChannel: Partial<import("vscode").OutputChannel>;
  let vscodeMock: {
    __setFakeChannel: (chan: Partial<import("vscode").OutputChannel>) => void;
  };

  beforeEach(() => {
    jest.resetModules();

    vscodeMock = require("vscode");
    messages = [];
    cleared = false;
    stubChannel = {
      appendLine(msg: string) {
        messages.push(msg);
      },
      clear() {
        cleared = true;
      },
    };
    vscodeMock.__setFakeChannel(stubChannel);
  });

  it("creates a new OutputChannel on first call", () => {
    const output = require("../../src/workspace/outputChannel");
    output.initializeOutputChannel();

    assert.strictEqual(output.outputChannel, stubChannel);
    assert.ok(
      messages.some((m) => m.includes("Java Message Key Navigator")),
      `Expected title log, got ${JSON.stringify(messages)}`,
    );
  });

  it("clears existing OutputChannel on subsequent calls", () => {
    const output = require("../../src/workspace/outputChannel");
    output.outputChannel = stubChannel;
    output.initializeOutputChannel();
    assert.ok(cleared, "Expected stubChannel.clear() to have been called");
  });
});
