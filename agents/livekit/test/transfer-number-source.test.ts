import { test } from "node:test";
import assert from "node:assert/strict";
import { initializeLogger } from "@livekit/agents";
import logger from "../lib/logger.js";
import { createTools } from "../lib/agent-tools.js";
import { modelSuppliesTransferNumber } from "../lib/transfer-number-source.js";

// run: npx tsx --test test/transfer-number-source.test.ts
initializeLogger({ pretty: false, level: "fatal" });

const build = (numberParam: Record<string, unknown>, seen: unknown[]) =>
  createTools({
    agent: {
      id: "agent-1",
      organisationId: "org-1",
      modelName: "livekit:openai/gpt-realtime",
      prompt: "x",
      keys: [],
      options: {},
      functions: [
        {
          name: "transfer",
          description: "Transfer the caller",
          implementation: "builtin",
          platform: "transfer",
          input_schema: { properties: { number: numberParam } },
        },
      ],
    } as any,
    call: { id: "call-1" } as any,
    room: {} as any,
    participant: { identity: "caller" } as any,
    sendMessage: async () => {},
    metadata: {} as any,
    onHangup: async () => ({ status: "OK" }) as any,
    onTransfer: async ({ args }: any) => {
      seen.push(args);
      return { status: "OK" } as any;
    },
    getTransferState: () => ({ state: "none", description: "" }),
  });

async function run(numberParam: Record<string, unknown>, refuse: string | undefined) {
  const seen: any[] = [];
  const warnings: any[] = [];
  const warn = logger.warn;
  const before = process.env.LIVEKIT_REFUSE_MODEL_TRANSFER_NUMBER;
  if (refuse === undefined) delete process.env.LIVEKIT_REFUSE_MODEL_TRANSFER_NUMBER;
  else process.env.LIVEKIT_REFUSE_MODEL_TRANSFER_NUMBER = refuse;
  (logger as any).warn = (obj: any, msg?: string) => { warnings.push({ obj, msg }); };
  try {
    const tool: any = build(numberParam, seen).functionTools.transfer;
    const result = await tool.execute({ number: "+442079460999" }, { ctx: {}, toolCallId: "t1" });
    return { seen, warnings, result: String(result) };
  } finally {
    (logger as any).warn = warn;
    if (before === undefined) delete process.env.LIVEKIT_REFUSE_MODEL_TRANSFER_NUMBER;
    else process.env.LIVEKIT_REFUSE_MODEL_TRANSFER_NUMBER = before;
  }
}

const fromModel = (w: any) => w.obj?.agentId === "agent-1" && /number from the model/.test(w.msg ?? "");

test("a number with no source is used by default, with a warning that names the agent", async () => {
  const { seen, warnings } = await run({ type: "string" }, undefined);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].number, "+442079460999");
  assert.equal(warnings.filter(fromModel).length, 1);
});

test("with the setting on, a number from the model is refused and no transfer starts", async () => {
  const { seen, warnings, result } = await run({ type: "string", source: "generated" }, "true");
  assert.equal(seen.length, 0);
  assert.match(result, /static|metadata/);
  assert.equal(warnings.filter(fromModel).length, 1);
});

test("a static number is used with no warning, setting on or off", async () => {
  for (const refuse of [undefined, "true"]) {
    const { seen, warnings } = await run({ type: "string", source: "static", from: "+442079460810" }, refuse);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].number, "+442079460810");
    assert.equal(warnings.filter(fromModel).length, 0);
  }
});

test("which functions take their number from the model", () => {
  const transfer = (number: unknown) => ({ implementation: "builtin", platform: "transfer", input_schema: { properties: { number } } }) as any;
  assert.equal(modelSuppliesTransferNumber(transfer({ type: "string" })), true);
  assert.equal(modelSuppliesTransferNumber(transfer({ source: "generated" })), true);
  assert.equal(modelSuppliesTransferNumber(transfer({ source: "static", from: "1" })), false);
  assert.equal(modelSuppliesTransferNumber(transfer({ source: "metadata", from: "a.b" })), false);
  assert.equal(modelSuppliesTransferNumber({ implementation: "rest", input_schema: { properties: { number: {} } } } as any), false);
});
