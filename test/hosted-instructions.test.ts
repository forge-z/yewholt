import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writePrivateJson } from "../src/control-files.js";
import { controlEvent, decryptControl, verifiedEnvelope, type Confirmation, type ControlType, type HostedOperation } from "../src/control-protocol.js";
import { DeployControl } from "../src/deploy-control.js";
import { HostedControl } from "../src/hosted-control.js";
import { generateKeyPair, ownerAuthTag, type NostrEvent } from "../src/nostr.js";
import { addPairing } from "../src/pairing.js";

const HOSTED_INSTRUCTIONS = "hosted-instructions" as unknown as ControlType;
type InstructionConfirmation = Confirmation & { instructions?: string };

type Fixture = ReturnType<typeof fixture>;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "yewholt-instructions-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const daemon = generateKeyPair();
  const provider = generateKeyPair();
  const owner = generateKeyPair();
  const agent = generateKeyPair();
  const community = "wss://community.example";
  const defaults = { relayUrl: community, model: { provider: "test", modelId: "offline", label: "test/offline" } };
  const authTag = ownerAuthTag(owner.secret, agent.pubkey);
  let issuedAt = Date.now();
  addPairing(home, provider.pubkey, "Fixture provider", issuedAt);
  const effects = {
    publishProfile: async () => {},
    updateName: async () => {},
    reconcileRemoval: async () => {},
  };
  const control = () => new DeployControl(home, daemon.secret, defaults, () => issuedAt + 1000);
  const deliver = async (event: NostrEvent): Promise<InstructionConfirmation> => {
    const reply = await control().handle(event, async () => false, effects);
    assert.ok(reply);
    const envelope = verifiedEnvelope(reply, provider.pubkey, "confirmation");
    assert.ok(envelope);
    return decryptControl(envelope, provider.secret, daemon.pubkey) as InstructionConfirmation;
  };
  const hostedEvent = (type: HostedOperation | typeof HOSTED_INSTRUCTIONS, body: unknown, at = ++issuedAt) =>
    controlEvent(provider.secret, daemon.pubkey, type, { requestId: randomUUID(), agentPubkey: agent.pubkey }, body, at);
  const context = () => ({ community, owner: owner.pubkey, authTag });
  const activate = async () => {
    const event = hostedEvent("hosted-activate", {
      ...context(), name: "Soul agent",
      agent: { name: "Soul agent", nsec: agent.secret, authTag, permissions: ["post", "read"] },
    });
    const confirmation = await deliver(event);
    assert.equal(confirmation.error, undefined);
  };
  const instructionsEvent = (instructions?: string, at = ++issuedAt) => hostedEvent(HOSTED_INSTRUCTIONS,
    instructions === undefined ? context() : { ...context(), instructions }, at);
  const read = async () => deliver(instructionsEvent());
  const write = async (instructions: string) => deliver(instructionsEvent(instructions));
  const soul = join(home, "bots", agent.pubkey, "SOUL.md");
  return { home, daemon, provider, owner, agent, community, defaults, authTag, effects, deliver, hostedEvent, activate,
    instructionsEvent, read, write, soul };
}

async function activated(f: Fixture): Promise<void> {
  await f.activate();
}

test("hosted instructions read empty, write atomically with private permissions, normalize CRLF, and read back", async (t) => {
  const f = fixture(t);
  await activated(f);
  const initial = await f.read();
  assert.equal(initial.ok, true);
  assert.equal(initial.instructions, "");

  const written = await f.write("A careful helper.\r\nAnswer plainly.");
  assert.equal(written.error, undefined);
  assert.equal(written.instructions, "A careful helper.\nAnswer plainly.");
  assert.equal(readFileSync(f.soul, "utf8"), "A careful helper.\nAnswer plainly.");
  assert.equal(statSync(f.soul).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.soul, "..")).mode & 0o777, 0o700);
  assert.equal(statSync(join(f.home, "bots")).mode & 0o777, 0o700);

  const reread = await f.read();
  assert.equal(reread.instructions, "A careful helper.\nAnswer plainly.");

  const cleared = await f.write("");
  assert.equal(cleared.error, undefined);
  assert.equal(cleared.instructions, "");
  assert.equal((await f.read()).instructions, "");
});

test("hosted instructions reject overlong text, control characters, and the agent secret", async (t) => {
  const f = fixture(t);
  await activated(f);
  assert.equal((await f.write("x".repeat(4097))).error, "hosted instructions too long");
  assert.equal((await f.write(`persona ${f.agent.secret.toUpperCase()}`)).error, "invalid hosted instructions");
  assert.equal((await f.write("bell\u0007")).error, "invalid hosted instructions");
  assert.equal((await f.write("carriage\ronly")).error, "invalid hosted instructions");
  assert.equal(existsSync(f.soul), false);

  const maximum = "é".repeat(2048);
  assert.equal((await f.write(maximum)).error, undefined);
  assert.equal(readFileSync(f.soul, "utf8"), maximum);
});

test("hosted instructions refuse stale updates and replaying the same write is idempotent", async (t) => {
  const f = fixture(t);
  await activated(f);
  const firstEvent = f.instructionsEvent("first persona");
  assert.equal((await f.deliver(firstEvent)).error, undefined);
  const secondEvent = f.instructionsEvent("second persona");
  assert.equal((await f.deliver(secondEvent)).error, undefined);
  const before = statSync(f.soul, { bigint: true });

  assert.equal((await f.deliver(firstEvent)).error, "stale hosted instructions update");
  assert.equal(readFileSync(f.soul, "utf8"), "second persona");
  const replay = await f.deliver(secondEvent);
  assert.equal(replay.error, undefined);
  assert.equal(replay.instructions, "second persona");
  assert.equal(statSync(f.soul, { bigint: true }).ino, before.ino);
});

test("hosted instructions require an active agent and refuse a removed agent; removal trashes SOUL.md", async (t) => {
  const inactive = fixture(t);
  writePrivateJson(join(inactive.home, "state", "hosted-agents", inactive.agent.pubkey + ".json"), {
    provider: inactive.provider.pubkey, owner: inactive.owner.pubkey, community: inactive.community,
    removed: false, activated: false,
  });
  assert.equal((await inactive.read()).error, "hosted agent is not active in this provider");

  const f = fixture(t);
  await activated(f);
  assert.equal((await f.write("remember me")).error, undefined);
  const removal = f.hostedEvent("hosted-remove", { community: f.community, owner: f.owner.pubkey, authTag: f.authTag });
  assert.equal((await f.deliver(removal)).error, undefined);
  assert.equal(existsSync(join(f.home, "bots", f.agent.pubkey)), false);
  const trash = readdirSync(join(f.home, "bots", ".trash"));
  assert.equal(trash.length, 1);
  assert.match(trash[0]!, new RegExp(`^${f.agent.pubkey}-\\d+$`));
  assert.equal(readFileSync(join(f.home, "bots", ".trash", trash[0]!, "SOUL.md"), "utf8"), "remember me");
  assert.equal((await f.read()).error, "hosted agent was removed");
  assert.equal((await f.write("too late")).error, "hosted agent was removed");
});

test("the existing removal reconcile also trashes the bot directory instead of deleting it", async (t) => {
  const f = fixture(t);
  const state = {
    provider: f.provider.pubkey, owner: f.owner.pubkey, community: f.community,
    removed: true, activated: false,
  };
  writePrivateJson(join(f.home, "state", "hosted-agents", f.agent.pubkey + ".json"), state);
  const botDir = join(f.home, "bots", f.agent.pubkey);
  mkdirSync(botDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botDir, "SOUL.md"), "archived", { mode: 0o600 });
  const provisioning = join(f.home, "agents", f.agent.pubkey + ".json");
  writePrivateJson(provisioning, { name: "Soul agent", nsec: f.agent.secret, authTag: f.authTag });
  const control = new HostedControl(f.home, f.defaults);
  assert.equal(control.reconcile({
    pubkey: f.agent.pubkey, ownerPubkey: f.owner.pubkey, name: "Soul agent", nsec: f.agent.secret, authTag: f.authTag,
    relayUrl: f.community, model: f.defaults.model, permissions: ["post", "read"], respondTo: "anyone", respondToAllowlist: [],
  }), false);
  assert.equal(existsSync(provisioning), false);
  assert.equal(existsSync(botDir), false);
  const trash = readdirSync(join(f.home, "bots", ".trash"));
  assert.equal(readFileSync(join(f.home, "bots", ".trash", trash[0]!, "SOUL.md"), "utf8"), "archived");
});
