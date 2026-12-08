import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { loadAgent, validateAgent, type AgentProvisioning } from "./agents.js";
import { readJson, record, writePrivateJson } from "./control-files.js";
import { controlEvent, decryptControl, verifiedEnvelope, type Confirmation, type ControlEnvelope, type ModelPage } from "./control-protocol.js";
import { HostedControl, hostedLastDeploy, type HostedEffects } from "./hosted-control.js";
import { pubkeyOf, type NostrEvent } from "./nostr.js";
import { addPairing, readPairing } from "./pairing.js";
import { ownerActivation, pairingProof, readPairingOffer, removePairingOffer, sameProof } from "./pairing-offer.js";
import { agentsDir } from "./paths.js";
import { sameRelay } from "./relay-url.js";

type Defaults = Pick<AgentProvisioning, "relayUrl" | "model">;
type JobError = "invalid provisioning" | "stale deploy";
type Receipt = { agentPubkey: string; error?: JobError };
type Head = {
  key: string; eventId: string; issuedAt: number; lastDeploy: number; digest: string; pending: boolean;
};
type Ledger = { version: 1; jobs: Record<string, Receipt>; agents: Record<string, Head> };
const ledgerPath = (home: string) => join(home, "state", "control.json");

function loadLedger(home: string): Ledger {
  const value = readJson(ledgerPath(home));
  if (value === undefined) return { version: 1, jobs: {}, agents: {} };
  if (!record(value) || value.version !== 1 || !record(value.jobs) || !record(value.agents)) {
    throw new Error("Invalid control state");
  }
  for (const item of Object.values(value.jobs)) {
    if (!record(item) || typeof item.agentPubkey !== "string" ||
        (item.error !== undefined && item.error !== "invalid provisioning" && item.error !== "stale deploy")) {
      throw new Error("Invalid control receipt");
    }
  }
  for (const item of Object.values(value.agents)) {
    if (!record(item) || typeof item.key !== "string" || typeof item.eventId !== "string" ||
        !Number.isSafeInteger(item.issuedAt) || !Number.isSafeInteger(item.lastDeploy) ||
        typeof item.digest !== "string" || typeof item.pending !== "boolean") throw new Error("Invalid control deploy state");
  }
  return value as Ledger;
}

export function lastDeploys(home: string): Map<string, number> {
  let deploys = new Map<string, number>();
  try {
    deploys = new Map(Object.entries(loadLedger(home).agents)
      .filter(([, head]) => !head.pending && head.lastDeploy > 0).map(([agent, head]) => [agent, head.lastDeploy]));
  } catch { /* No legacy deploy evidence. */ }
  try {
    for (const name of readdirSync(join(home, "state", "hosted-agents"))) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const pubkey = name.slice(0, -5);
      const at = hostedLastDeploy(home, pubkey);
      if (at) deploys.set(pubkey, at);
    }
  } catch { /* No hosted deploy evidence. */ }
  return deploys;
}

function provisioningFile({ name, nsec, authTag, relayUrl, model, permissions, respondTo, respondToAllowlist, channelId }: AgentProvisioning) {
  return {
    name, nsec, authTag, relayUrl, model: Object.values(model).every((value) => value.trim()) ? model : undefined,
    permissions, respondTo, respondToAllowlist, channelId,
  };
}

function digest(file: ReturnType<typeof provisioningFile>): string {
  return createHash("sha256").update(JSON.stringify(file)).digest("hex");
}

function modelPage(models: string[], offset: number): ModelPage {
  const page: string[] = [];
  let size = 0;
  for (const model of models.slice(offset)) {
    size += Buffer.byteLength(JSON.stringify(model)) + 1;
    if (size > 20_000) break;
    page.push(model);
  }
  const next = offset + page.length;
  return { models: page, ...(next < models.length && { next }) };
}

export class DeployControl {
  readonly pubkey: string;
  private readonly hosted: HostedControl;

  constructor(readonly home: string, private readonly secret: string,
    private readonly defaults: Defaults, private readonly now = () => Date.now(),
    private readonly scope?: { primaryRelay: string }) {
    this.pubkey = pubkeyOf(secret);
    this.hosted = new HostedControl(home, defaults);
  }

  reconcileHosted(agent: AgentProvisioning): boolean {
    return this.hosted.reconcile(agent);
  }

  async handle(event: NostrEvent, reserved: (pubkey: string) => Promise<boolean>, effects?: HostedEffects): Promise<NostrEvent | null> {
    const envelope = verifiedEnvelope(event, this.pubkey, "deploy") ??
      verifiedEnvelope(event, this.pubkey, "hosted-activate") ??
      verifiedEnvelope(event, this.pubkey, "hosted-profile") ??
      verifiedEnvelope(event, this.pubkey, "hosted-remove") ??
      verifiedEnvelope(event, this.pubkey, "hosted-model") ??
      verifiedEnvelope(event, this.pubkey, "hosted-instructions") ??
      verifiedEnvelope(event, this.pubkey, "hosted-models") ??
      verifiedEnvelope(event, this.pubkey, "pair");
    if (!envelope) return null;
    const confirmation: Confirmation = { job: envelope.requestId, agentPubkey: envelope.agentPubkey, ok: false };
    const now = this.now();
    const relay = this.defaults.relayUrl;
    const pairingRelay = this.scope && relay !== this.scope.primaryRelay ? relay : undefined;
    if (envelope.type === "pair") {
      try {
        confirmation.error = await this.pair(event, envelope, now, pairingRelay, effects);
      } catch {
        confirmation.error = "pairing could not be recorded";
      }
      confirmation.ok = confirmation.error === undefined;
      return controlEvent(this.secret, event.pubkey, "confirmation", envelope, confirmation, this.now());
    }
    try {
      if (envelope.type === "hosted-activate" && !readPairing(this.home, event.pubkey, pairingRelay)) {
        await this.pairOwner(event, envelope, now, pairingRelay, effects);
      }
      const pairing = readPairing(this.home, event.pubkey, pairingRelay);
      const offerSince = !pairing && envelope.type === "hosted-models" ? this.ownerOfferSince(now) : undefined;
      const since = pairing?.pairedAt ?? offerSince;
      if (since === undefined) confirmation.error = "provider not paired";
      else if (envelope.issuedAt < since || envelope.issuedAt > now + 60_000) {
        confirmation.error = "deploy outside pairing window";
      } else {
        let body: unknown;
        try {
          body = decryptControl(envelope, this.secret, event.pubkey);
        } catch {
          confirmation.error = "invalid ciphertext";
        }
        if (!confirmation.error) {
          const authorized = () => pairing ? readPairing(this.home, event.pubkey, pairingRelay)?.pairedAt === pairing.pairedAt
            : this.ownerOfferSince(this.now()) === offerSince;
          if (envelope.type === "hosted-models") {
            if (!authorized()) confirmation.error = "provider not paired";
            else if (now - envelope.issuedAt > 60_000 || envelope.agentPubkey !== this.pubkey ||
                !record(body) || typeof body.offset !== "number" || !Number.isSafeInteger(body.offset) ||
                body.offset < 0 || !effects?.models ||
                (this.scope && (body.relay !== undefined || pairingRelay) &&
                  !(typeof body.relay === "string" && sameRelay(body.relay, relay)))) confirmation.error = "model catalog unavailable";
            else {
              const models = await effects.models();
              const missing = body.doctor === true && body.offset === 0 && !models.length
                ? await effects.piLoginMissing?.() : undefined;
              if (authorized()) {
                confirmation.catalog = modelPage(models, body.offset);
                if (missing !== undefined) confirmation.piLoginMissing = missing;
              } else {
                confirmation.error = "provider not paired";
              }
            }
          } else {
            const isReserved = envelope.agentPubkey === this.pubkey || await reserved(envelope.agentPubkey);
            if (!authorized()) confirmation.error = "provider not paired";
            else if (envelope.type === "deploy") confirmation.error = this.hosted.manages(envelope.agentPubkey)
              ? "agent is managed by hosted control" : this.apply(event, envelope, body, isReserved, now);
            else if (envelope.type !== "confirmation" && envelope.type !== "wake-delegation" && effects) {
              if (this.scope && !(record(body) && typeof body.community === "string" && sameRelay(body.community, relay))) {
                confirmation.error = "hosted operation belongs to another relay";
              } else {
                confirmation.error = await this.hosted.apply(envelope.type, event, envelope, body, isReserved, now, effects, authorized, confirmation);
              }
            } else confirmation.error = "hosted control unavailable";
          }
        }
      }
    } catch {
      confirmation.error = "deploy could not be recorded";
    }
    confirmation.ok = confirmation.error === undefined;
    return controlEvent(this.secret, event.pubkey, "confirmation", envelope, confirmation, this.now());
  }

  /** While an owner offer is open, any provider may read the model catalog so the owner can pick a model before the activation that pairs it. */
  private ownerOfferSince(now: number): number | undefined {
    const offer = readPairingOffer(this.home, now);
    return offer?.owner && sameRelay(offer.relayUrl, this.defaults.relayUrl) ? offer.createdAt : undefined;
  }

  /** Pairs the first provider that activates an agent the offer's owner signed for, while the offer is open. */
  private async pairOwner(event: NostrEvent, envelope: ControlEnvelope, now: number, pairingRelay: string | undefined,
    effects?: HostedEffects): Promise<void> {
    const offer = readPairingOffer(this.home, now);
    if (!offer?.owner || !sameRelay(offer.relayUrl, this.defaults.relayUrl) ||
        envelope.issuedAt < offer.createdAt || envelope.issuedAt > now + 60_000) return;
    let body: unknown;
    try {
      body = decryptControl(envelope, this.secret, event.pubkey);
    } catch {
      return;
    }
    if (!ownerActivation(offer, body, envelope.agentPubkey)) return;
    addPairing(this.home, event.pubkey, "Buzz provider", Math.min(envelope.issuedAt, now), pairingRelay);
    removePairingOffer(this.home);
    try {
      await effects?.paired?.();
    } catch { /* The stale profile tag only advertises an offer that no longer exists. */ }
  }

  /** Pairs the first provider that proves it holds the invite this daemon joined with. */
  private async pair(event: NostrEvent, envelope: ControlEnvelope, now: number, pairingRelay: string | undefined,
    effects?: HostedEffects): Promise<string | undefined> {
    if (envelope.agentPubkey !== this.pubkey) return "invalid pairing request";
    if (readPairing(this.home, event.pubkey, pairingRelay)) return undefined;
    const offer = readPairingOffer(this.home, now);
    if (!offer) return "no pairing offer";
    if (!sameRelay(offer.relayUrl, this.defaults.relayUrl)) return "pairing offer belongs to another relay";
    if (envelope.issuedAt < offer.createdAt || envelope.issuedAt > now + 60_000) return "pairing request outside offer window";
    let body: unknown;
    try {
      body = decryptControl(envelope, this.secret, event.pubkey);
    } catch {
      return "invalid ciphertext";
    }
    if (!record(body) || !sameProof(body.proof, pairingProof(offer.key, event.pubkey, this.pubkey, envelope.requestId))) {
      return "invalid pairing proof";
    }
    const label = typeof body.label === "string" ? body.label.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 128) : "";
    addPairing(this.home, event.pubkey, label || "Buzz provider", now, pairingRelay);
    removePairingOffer(this.home);
    try {
      await effects?.paired?.();
    } catch { /* The stale profile tag only advertises an offer that no longer exists. */ }
    return undefined;
  }

  private apply(event: NostrEvent, envelope: ControlEnvelope, body: unknown, reserved: boolean, now: number): JobError | undefined {
    const { agentPubkey, requestId, issuedAt } = envelope;
    const otherRelay = this.scope && this.defaults.relayUrl !== this.scope.primaryRelay;
    const key = otherRelay ? `${this.defaults.relayUrl}:${event.pubkey}:${requestId}` : `${event.pubkey}:${requestId}`;
    const state = loadLedger(this.home);
    const path = join(agentsDir(this.home), `${agentPubkey}.json`);
    const actual = loadAgent(path, agentPubkey, this.scope ? { ...this.defaults, relayUrl: this.scope.primaryRelay } : this.defaults);
    if (this.scope && "nsec" in actual && !sameRelay(actual.relayUrl, this.defaults.relayUrl)) return "invalid provisioning";
    const actualDigest = "nsec" in actual ? digest(provisioningFile(actual)) : undefined;
    let head = state.agents[agentPubkey];
    if (head?.pending && head.digest === actualDigest) {
      head = { ...head, pending: false };
      state.agents[agentPubkey] = head;
      state.jobs[head.key] = { agentPubkey };
      writePrivateJson(ledgerPath(this.home), state);
    }
    const prior = state.jobs[key];
    if (prior) return prior.agentPubkey === agentPubkey ? prior.error : "invalid provisioning";
    const recordResult = (error?: JobError) => {
      state.jobs[key] = { agentPubkey, error };
      writePrivateJson(ledgerPath(this.home), state);
      return error;
    };
    const parsed = record(body) && body.channelId === null ? { ...body, channelId: undefined } : body;
    const validated = validateAgent(parsed, agentPubkey, this.defaults);
    if (reserved || !("nsec" in validated) || (this.scope &&
        ((otherRelay && !(record(body) && typeof body.relayUrl === "string")) || !sameRelay(validated.relayUrl, this.defaults.relayUrl)))) {
      return recordResult("invalid provisioning");
    }
    const file = provisioningFile(validated);
    const nextDigest = digest(file);
    const retry = head?.pending && head.key === key && head.digest === nextDigest;
    if (head?.pending && head.key === key && !retry) return "invalid provisioning";
    if (head && !retry && (issuedAt < head.issuedAt || (issuedAt === head.issuedAt && event.id >= head.eventId))) {
      return recordResult("stale deploy");
    }
    const changed = actualDigest !== nextDigest;
    const nextHead: Head = retry ? head : {
      key, issuedAt, eventId: event.id, lastDeploy: changed ? now : head?.lastDeploy ?? 0, digest: nextDigest, pending: changed,
    };
    state.agents[agentPubkey] = nextHead;
    if (changed) {
      // The digest lets a replay distinguish an interrupted install from one already renamed.
      writePrivateJson(ledgerPath(this.home), state);
      writePrivateJson(path, file);
    }
    nextHead.pending = false;
    return recordResult();
  }
}
