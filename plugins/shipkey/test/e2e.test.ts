// The plugin's script, run as an agent runs it (its own process, under Node), against this repository's real issuer
// and gateway on this machine, with a software passkey as the owner. Nothing here is mocked except the model
// provider behind the gateway.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import gateway from "../../../vendor/shipkey/packages/gateway/src/index";
import { parseCiRules } from "../../../vendor/shipkey/packages/issuer/src/ci";
import { ruleHash } from "../../../vendor/shipkey/packages/issuer/src/deploys";
import issuer, { type Env as IssuerEnv, valueBinding } from "../../../vendor/shipkey/packages/issuer/src/index";
import { ed25519Pkcs8, type Passkey, passkey, sqliteD1 } from "../../../vendor/shipkey/packages/issuer/test/helpers";
import provisioner, { type Env as ProvisionerEnv } from "../../../vendor/shipkey/packages/provisioner/src/index";
import { sqliteD1 as provisionerD1 } from "../../../vendor/shipkey/packages/provisioner/test/helpers";
import { verifyPoolDocument } from "../../../vendor/shipkey/packages/gateway/src/pools";
import { parseLink } from "../skills/shipkey/shipkey-agent.mjs";

const SCRIPT = join(import.meta.dir, "../skills/shipkey/shipkey-agent.mjs");
const REAL_OPENAI_KEY = "sk-real-openai-never-leaves-the-gateway";
const REAL_INTERNAL_KEY = "real-internal-key";
const SHARED_VALUE = "shared-test-value";
const APP_ID = "ABCDE12345.com.example.shipkey";
const RULE = {
  name: "gateway-deploy",
  repository: "acme/infra",
  repositoryId: "1234",
  ref: "refs/heads/main",
  workflow: ".github/workflows/gateway.yml",
  minutes: 30,
  cloudflare: [{ scope: "worker", workers: ["07b64b3260f54ad8a64a3ad3dbd9161f"], permissions: ["Individual Workers Editor"] }],
  approval: "passkey"
};

let db: ReturnType<typeof sqliteD1>;
let owner: Passkey;
let issuerUrl: string;
let gatewayUrl: string;
let plainUrl: string;     // an issuer that names no app and has a base path
let strayUrl: string;     // something that is not an issuer
let nodeUrl: string;      // a self-hosted node: says so, and names its gateway on its own origin
let servers: { stop(force?: boolean): void }[] = [];
let scratch: string;
let seen: { path: string; headers: Record<string, string> }[] = [];
let upstream: { url: string; authorization: string | null }[] = [];
const realFetch = globalThis.fetch;

function issuerEnv(origin: string, over: Partial<IssuerEnv> = {}): IssuerEnv {
  return {
    DB: db,
    GRANT_MANIFEST: { tokenHours: 12, renewDays: 7, read: { keys: { workspace: ["SHARED_TEST_TOKEN"] } }, gateway: { providers: ["openai", "internal"] }, profiles: { deploy: { tokenHours: 2, renewDays: 1, gateway: { providers: ["openai"] } } },
      capabilities: {
        "mail.send": { mode: "once", tokenHours: 2, renewDays: 1, description: "Send mail", tier: "red", read: { keys: { mail: ["MAIL_TOKEN"] } } },
        "dns.read": { mode: "standing", tokenHours: 12, renewDays: 7, description: "Read DNS", tier: "green", read: { keys: { dns: ["DNS_TOKEN"] } } }
      } },
    APPROVERS: JSON.stringify([{ id: owner.id, name: "owner", publicKey: owner.publicKey }]),
    RP_ID: "127.0.0.1",
    RP_ORIGIN: origin,
    RP_NAME: "Test keys",
    ISSUER_URL: origin,
    GATEWAY_AUDIENCE: "gw-test",
    GRANT_SIGNING_KEY: signing.pem,
    APPLE_APP_IDS: [APP_ID],
    CI_RULES: JSON.stringify([RULE]),
    [valueBinding("workspace", "SHARED_TEST_TOKEN")]: SHARED_VALUE,
    [valueBinding("mail", "MAIL_TOKEN")]: "mail-value",
    [valueBinding("dns", "DNS_TOKEN")]: "dns-value",
    ...over
  } as IssuerEnv;
}

let signing: { pem: string; x: string };
let poolSigning: { pem: string; x: string };
const seenPool: Record<string, string>[] = [];
const poolStore = new Map<string, string>();
const provisionerDb = provisionerD1();

// The deployment's provisioner, on the issuer's host under /provision as in production. It knows an agent by the
// gateway token the issuer gave it, and the owner by the same passkey.
function provisionerEnv(origin: string): ProvisionerEnv {
  return {
    DB: provisionerDb, RP_ID: "127.0.0.1", ORIGIN: origin,
    APPROVERS: [{ id: owner.id, name: "owner", publicKey: owner.publicKey }],
    PROVISION_SIGNING_KEY: poolSigning.pem, REQUESTER_PUBLIC_KEYS: JSON.stringify([signing.x]), GATEWAY_AUDIENCE: "gw-test",
    PROVIDERS: "openai,internal", PROTECTED_WORKERS: "shipkey-gateway", CLOUDFLARE_ACCOUNT_ID: "acct",
    GATEWAY_KEYS: JSON.stringify(["openai"]), POOL_SECRETS: "OPENAI_GIFT_1,OPENAI_PROD_1",
    POOL_STORE: { put: async (key: string, value: string) => { poolStore.set(key, value); } }
  } as unknown as ProvisionerEnv;
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "shipkey-plugin-"));
  db = sqliteD1();
  signing = await ed25519Pkcs8();
  poolSigning = await ed25519Pkcs8();

  const serve = (fetch: (request: Request, url: string) => Response | Promise<Response>) => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => fetch(request, `http://127.0.0.1:${server.port}`) });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  };

  issuerUrl = serve((request, origin) => {
    const path = new URL(request.url).pathname;
    if (path === "/provision" || path.startsWith("/provision/")) {
      seenPool.push(Object.fromEntries(request.headers));
      return provisioner.fetch(request, provisionerEnv(origin));
    }
    seen.push({ path, headers: Object.fromEntries(request.headers) });
    return issuer.fetch(request, issuerEnv(origin, { PROVISIONER_URL: `${origin}/provision` }));
  });
  owner = await passkey("ES256", "127.0.0.1", issuerUrl);
  plainUrl = serve((request, origin) => issuer.fetch(request, issuerEnv(origin, { BASE_PATH: "/keys", ISSUER_URL: `${origin}/keys`, APPLE_APP_IDS: undefined, DB: plainDb })));
  strayUrl = serve((request) => {
    const path = new URL(request.url).pathname;
    // Claims to be an issuer whose API lives somewhere else.
    if (path === "/elsewhere/.well-known/shipkey.json") return Response.json({ version: 1, name: "x", api: "https://other.example.com" });
    return Response.json({ ok: true, service: "something-else" });
  });
  nodeUrl = serve((request, origin) => {
    const path = new URL(request.url).pathname;
    if (path === "/.well-known/shipkey.json") return Response.json({ version: 1, name: "Home node", rpId: "127.0.0.1", api: origin, apps: [], kind: "node", gateway: `${origin}/gateway` });
    if (path === "/gateway/healthz") return Response.json({ ok: true, service: "shipkey-gateway" });
    return Response.json({ error: "not_found" }, { status: 404 });
  });
  gatewayUrl = serve((request) => gateway.fetch(request, {
    GRANT_PUBLIC_KEYS: JSON.stringify([signing.x]),
    REVOCATION_URL: `${issuerUrl}/revoked`,
    GRANT_AUDIENCE: "gw-test",
    PROVIDERS: { openai: true, internal: { base: "https://upstream.example.com", key: "INTERNAL_API_KEY", inject: [{ type: "bearer" }] } },
    OPENAI_API_KEY: REAL_OPENAI_KEY,
    INTERNAL_API_KEY: REAL_INTERNAL_KEY
  }));

  // The providers behind the gateway: what they were sent is the proof that the real key was swapped in.
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.openai.com/") || url.startsWith("https://upstream.example.com/")) {
      const headers = new Headers(input instanceof Request ? input.headers : init.headers);
      upstream.push({ url, authorization: headers.get("authorization") });
      return Response.json({ object: "list", data: [{ id: "model-from-the-provider" }] });
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
});

const plainDb = sqliteD1();

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const server of servers) server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

interface Run { code: number; out: string; err: string; json: any }

async function run(home: string, args: string[], env: Record<string, string> = {}): Promise<Run> {
  const child = Bun.spawn(["node", SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: scratch, SHIPKEY_AGENT_HOME: join(scratch, home), SHIPKEY_POLL_SECONDS: "0.1", ...env },
    stdout: "pipe",
    stderr: "pipe"
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  let json: any = null;
  try { json = JSON.parse(out); } catch { /* text */ }
  return { code, out, err, json };
}

async function post(base: string, path: string, body: unknown) {
  const response = await realFetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, data: (await response.json()) as any };
}

// The owner, on the approval page or in the app: reads the request by its check code and signs the decision.
async function decide(action: "approve" | "reject", id: string, code: string) {
  const options = await post(issuerUrl, `/grants/${id}/${action}/options`, { code });
  expect(options.status).toBe(200);
  const done = await post(issuerUrl, `/grants/${id}/${action}`, { code, credential: await owner.sign(options.data.publicKey.challenge) });
  expect(done.status).toBe(200);
  return done.data;
}

async function decideDeploy(action: "approve" | "reject", id: string) {
  const options = await post(issuerUrl, `/ci/approvals/${id}/${action}/options`, {});
  expect(options.status).toBe(200);
  const done = await post(issuerUrl, `/ci/approvals/${id}/${action}`, { credential: await owner.sign(options.data.publicKey.challenge) });
  expect(done.status).toBe(200);
}

async function deployAsk(sha: string) {
  const id = `ca-${sha.slice(0, 24)}`;
  const now = Date.now();
  db.sqlite.query(
    "INSERT INTO ci_approvals (id, rule, rule_hash, repository, ref, sha, workflow, run_id, actor, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, '77', 'octocat', 'pending', ?, ?)"
  ).run(id, RULE.name, await ruleHash(parseCiRules([RULE])[0]), RULE.repository, RULE.ref, sha, RULE.workflow, now, now + 3_600_000);
  return id;
}

const saved = (home: string, name: string) => JSON.parse(readFileSync(join(scratch, home, name), "utf8"));
const mode = (path: string) => statSync(path).mode & 0o777;

describe("before anything is set up", () => {
  test("it says what to ask the person for", async () => {
    const status = await run("fresh", ["status", "--json"]);
    expect(status).toMatchObject({ code: 0, json: { setUp: false } });
    const ensure = await run("fresh", ["ensure"]);
    expect(ensure.code).toBe(1);
    expect(ensure.err).toContain("setup --issuer");
    expect((await run("fresh", ["exec", "--", "node", "-e", "0"])).code).toBe(1);
    expect((await run("fresh", ["nonsense"])).code).toBe(2);
    expect((await run("fresh", ["--help"])).out).toContain("ensure");
    expect((await run("fresh", ["--version"])).out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("setup", () => {
  test("reads what the issuer says about itself and checks the gateway", async () => {
    const done = await run("main", ["setup", "--issuer", `${issuerUrl}/`, "--gateway", gatewayUrl, "--env", "ci-box", "--json"]);
    expect(done.code).toBe(0);
    expect(done.json).toMatchObject({ issuer: issuerUrl, name: "Test keys", apps: [APP_ID], deployApprovals: true, gateway: gatewayUrl, gatewayCheck: "checked", env: "ci-box" });
    expect(saved("main", "config.json")).toMatchObject({ issuer: issuerUrl, gateway: gatewayUrl, env: "ci-box" });
    expect(mode(join(scratch, "main", "config.json"))).toBe(0o600);
    expect(mode(join(scratch, "main"))).toBe(0o700);
  });

  test("finds the API under a base path", async () => {
    const done = await run("plain", ["setup", "--issuer", plainUrl, "--json"]);
    expect(done.json).toMatchObject({ issuer: `${plainUrl}/keys`, apps: [], gateway: null });
    const text = await run("plain", ["setup", "--issuer", plainUrl]);
    expect(text.out).toContain("names no app");
    expect(text.out).toContain("Gateway:  not set");
  });

  test("a self-hosted node: its gateway is taken from what it says, and the tailnet is mentioned", async () => {
    const done = await run("node", ["setup", "--issuer", nodeUrl, "--json"]);
    expect(done.json).toMatchObject({ issuer: nodeUrl, kind: "node", gateway: `${nodeUrl}/gateway`, gatewayCheck: "checked" });
    expect((await run("node", ["setup", "--issuer", nodeUrl])).out).toContain("Tailscale tailnet");
    const plan = await run("node", ["cloud-setup", "--platform", "generic", "--ref", "main", "--json"]);
    if (plan.code === 0) expect(JSON.stringify(plan.json.steps[0])).toContain("tag:shipkey-agent");
  });

  test("refuses what is not an issuer, not https, or points elsewhere", async () => {
    const stray = await run("bad", ["setup", "--issuer", strayUrl, "--json"]);
    expect(stray).toMatchObject({ code: 1, json: { error: "not_an_issuer" } });
    expect((await run("bad", ["setup", "--issuer", `${strayUrl}/elsewhere`, "--json"])).json.error).toBe("not_an_issuer");
    expect((await run("bad", ["setup", "--issuer", "http://issuer.example.com", "--json"])).json.error).toBe("invalid_url");
    expect((await run("bad", ["setup", "--issuer", issuerUrl, "--env", "Not A Name", "--json"])).json.error).toBe("invalid_env");
    expect((await run("bad", ["setup", "--json"])).code).toBe(2);
    expect(existsSync(join(scratch, "bad", "config.json"))).toBe(false);
    // A gateway address that is something else is kept, and said to be unchecked.
    const odd = await run("odd", ["setup", "--issuer", issuerUrl, "--gateway", strayUrl, "--json"]);
    expect(odd.json.gatewayCheck).toBe("unchecked");
  });
});

describe("a grant", () => {
  let pending: { id: string; code: string; link: string };
  let tokens: string[] = [];

  test("asking prints the check code, the link that opens the app, and a QR code", async () => {
    const asked = await run("main", ["ensure", "--json", "--note", "plugin test"]);
    expect(asked.code).toBe(2);
    expect(asked.json).toMatchObject({ status: "pending", env: "ci-box", opensIn: "app" });
    expect((await run("first", ["ensure"], { SHIPKEY_ISSUER: issuerUrl, SHIPKEY_ENV: "first-box" })).out).toStartWith('Asked for a grant as "first-box"');
    pending = asked.json;
    expect(pending.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(pending.link).toBe(`${issuerUrl}/#${pending.code}`);
    // The link is one the app accepts, and names the request the issuer holds.
    expect(parseLink(pending.link, { loopback: true })).toMatchObject({ kind: "grant", value: pending.code, api: issuerUrl });
    const found = await post(issuerUrl, "/approvals/find", { code: pending.code });
    expect(found.data).toMatchObject({ id: pending.id, env: "ci-box", note: "plugin test", status: "pending" });
    expect(mode(join(scratch, "main", "pending.json"))).toBe(0o600);
  });

  test("asking again shows the same request, as text with the code to scan", async () => {
    const svg = join(scratch, "code.svg");
    const again = await run("main", ["request", "--qr-svg", svg]);
    expect(again.code).toBe(2);
    expect(again.out).toContain("A request already waits");
    expect(again.out).toContain(`Check code: ${pending.code}`);
    expect(again.out).toContain(pending.link);
    expect(again.out).toContain("opens the app");
    expect(again.out).toMatch(/█▀▀▀▀▀█|█ ▄▄▄▄▄ █/);
    expect(readFileSync(svg, "utf8")).toStartWith("<svg");
    expect((await run("main", ["ensure", "--no-qr"])).out).not.toContain("█");
    expect((await post(issuerUrl, "/approvals/find", { code: pending.code })).data.id).toBe(pending.id);
    expect((await run("main", ["status", "--json"])).json.pending).toEqual(pending.id ? { id: pending.id, code: pending.code, link: pending.link } : null);
  });

  test("--open opens the link on this computer", async () => {
    const opener = join(scratch, "opener.sh");
    writeFileSync(opener, `#!/bin/sh\nprintf '%s' "$1" > "${join(scratch, "opened.txt")}"\n`);
    chmodSync(opener, 0o755);
    const opened = await run("main", ["request", "--open", "--json"], { SHIPKEY_OPEN: opener });
    expect(opened.json.opened).toBe(true);
    expect(readFileSync(join(scratch, "opened.txt"), "utf8")).toBe(pending.link);
    const failed = await run("main", ["request", "--open", "--json"], { SHIPKEY_OPEN: join(scratch, "no-such-opener") });
    expect(failed.json.opened).toBe(false);
  });

  test("waiting returns while the person has not decided", async () => {
    const waited = await run("main", ["wait", "--timeout", "0.3", "--json"]);
    expect(waited).toMatchObject({ code: 2, json: { status: "pending", id: pending.id } });
    expect((await run("main", ["exec", "--", "node", "-e", "0"])).code).toBe(3);
  });

  test("once the owner approved with a passkey, the grant is collected", async () => {
    const approving = (async () => {
      await Bun.sleep(300);
      return decide("approve", pending.id, pending.code);
    })();
    const waited = await run("main", ["wait", "--timeout", "20", "--json"]);
    const approved = await approving;
    expect(waited.code).toBe(0);
    expect(waited.json.grant).toMatchObject({ id: pending.id, env: "ci-box", live: true, gatewayProviders: ["internal", "openai"], gateway: "issued", services: ["workspace"] });
    expect(waited.json.pending).toBeNull();
    const grant = saved("main", "grant.json");
    tokens = [grant.token, grant.gatewayToken];
    expect(tokens.every((token) => typeof token === "string" && token.length > 20)).toBe(true);
    expect(mode(join(scratch, "main", "grant.json"))).toBe(0o600);
    expect(existsSync(join(scratch, "main", "pending.json"))).toBe(false);
    expect(waited.out + waited.err).not.toContain(grant.token);
    expect(waited.out + waited.err).not.toContain(grant.gatewayToken);
    // The owner's side got the environment key, once; the agent never did.
    expect(typeof approved.envKeyValue).toBe("string");
    expect(JSON.stringify(grant)).not.toContain(approved.envKeyValue);
    writeFileSync(join(scratch, "env-key.txt"), approved.envKeyValue);
  });

  test("status and the gateway's routes never show a token", async () => {
    const status = await run("main", ["status"]);
    expect(status.out).toContain("live for 12 h more");
    expect(status.out).toContain("gateway: internal openai");
    const routes = await run("main", ["gateway", "--json"]);
    expect(routes.json.routes).toEqual([
      { provider: "internal", baseVariable: "SHIPKEY_GATEWAY_INTERNAL_URL", baseUrl: `${gatewayUrl}/internal`, keyVariable: null },
      { provider: "openai", baseVariable: "OPENAI_BASE_URL", baseUrl: `${gatewayUrl}/openai/v1`, keyVariable: "OPENAI_API_KEY" }
    ]);
    const ensure = await run("main", ["ensure"]);
    expect(ensure.code).toBe(0);
    const env = await run("main", ["env"]);
    expect(env.out).toContain(`export OPENAI_BASE_URL='${gatewayUrl}/openai/v1'`);
    expect(env.out).toContain("export OPENAI_API_KEY='<hidden>'");
    for (const shown of [status, routes, ensure, env, await run("main", ["gateway"]), await run("main", ["env", "--format", "json"]), await run("main", ["env", "--format", "dotenv"])]) {
      for (const token of tokens) expect(shown.out + shown.err).not.toContain(token);
    }
  });

  test("the gateway is up and takes the grant's token", async () => {
    upstream = [];
    const check = await run("main", ["gateway", "check", "--json"]);
    expect(check).toMatchObject({ code: 0, json: { health: "up", token: "accepted" } });
    expect(upstream).toEqual([{ url: "https://upstream.example.com/", authorization: `Bearer ${REAL_INTERNAL_KEY}` }]);
    const stray = await run("odd", ["gateway", "check", "--json"]);
    expect(stray).toMatchObject({ code: 1, json: { health: "not_a_gateway" } });
    expect((await run("plain", ["gateway", "check", "--json"])).json.error).toBe("no_gateway");
  });

  test("a command run through exec reaches the provider with the real key, which it never sees", async () => {
    upstream = [];
    const program = "fetch(process.env.OPENAI_BASE_URL + '/models', { headers: { authorization: 'Bearer ' + process.env.OPENAI_API_KEY } }).then((r) => r.text()).then((t) => console.log(t, JSON.stringify(Object.entries(process.env).filter(([k]) => /OPENAI|SHIPKEY_GATEWAY|SHARED/.test(k)))))";
    const done = await run("main", ["exec", "--service", "workspace", "--", "node", "-e", program]);
    expect(done.code).toBe(0);
    expect(done.out).toContain("model-from-the-provider");
    expect(upstream).toEqual([{ url: "https://api.openai.com/v1/models", authorization: `Bearer ${REAL_OPENAI_KEY}` }]);
    expect(done.out).not.toContain(REAL_OPENAI_KEY);
    expect(done.out).toContain(`["OPENAI_API_KEY","${tokens[1]}"]`);
    expect(done.out).toContain(`["SHIPKEY_GATEWAY_INTERNAL_URL","${gatewayUrl}/internal"]`);
    expect(done.out).toContain(`["SHARED_TEST_TOKEN","${SHARED_VALUE}"]`);
    // A provider the deployment added itself.
    upstream = [];
    const own = await run("main", ["exec", "--", "node", "-e", "fetch(process.env.SHIPKEY_GATEWAY_INTERNAL_URL + '/things', { headers: { authorization: 'Bearer ' + process.env.SHIPKEY_GATEWAY_TOKEN } }).then((r) => console.log(r.status))"]);
    expect(own.out.trim()).toBe("200");
    expect(upstream).toEqual([{ url: "https://upstream.example.com/things", authorization: `Bearer ${REAL_INTERNAL_KEY}` }]);
  });

  test("exec passes the command's own flags and exit code through", async () => {
    expect((await run("main", ["exec", "--", "node", "-e", "process.exit(7)"])).code).toBe(7);
    expect((await run("main", ["exec", "node", "--version"])).out).toMatch(/^v\d+/);
    expect((await run("main", ["exec", "--", "no-such-command-here"])).code).toBe(127);
    expect((await run("main", ["exec"])).code).toBe(2);
    const refused = await run("main", ["exec", "--service", "billing", "--", "node", "-e", "0"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("reads nothing of that service");
  });

  test("env --export and --write hold the real values, for the user alone", async () => {
    const exported = await run("main", ["env", "--export"]);
    expect(exported.out).toContain(`export OPENAI_API_KEY='${tokens[1]}'`);
    expect(exported.out).toContain(`export SHIPKEY_GATEWAY_URL='${gatewayUrl}'`);
    const target = join(scratch, "dot.env");
    const written = await run("main", ["env", "--write", target, "--format", "dotenv", "--service", "workspace", "--json"]);
    expect(written.json.variables).toEqual(expect.arrayContaining(["OPENAI_API_KEY", "OPENAI_BASE_URL", "SHIPKEY_GATEWAY_TOKEN", "SHARED_TEST_TOKEN"]));
    expect(written.out).not.toContain(tokens[1]);
    expect(mode(target)).toBe(0o600);
    expect(readFileSync(target, "utf8")).toContain(`OPENAI_API_KEY="${tokens[1]}"\n`);
    expect(readFileSync(target, "utf8")).toContain(`SHARED_TEST_TOKEN="${SHARED_VALUE}"\n`);
    expect((await run("main", ["env", "--format", "xml"])).code).toBe(2);
  });

  test("a grant about to expire is renewed without the person, once per grant", async () => {
    const before = saved("main", "grant.json");
    const renewed = await run("main", ["ensure", "--json"], { SHIPKEY_RENEW_MINUTES: "100000" });
    expect(renewed.code).toBe(0);
    const after = saved("main", "grant.json");
    expect(after.id).not.toBe(before.id);
    expect(after.renewedFrom).toBe(before.id);
    expect(renewed.json.grant).toMatchObject({ id: after.id, live: true });
    expect(renewed.json.pending).toBeNull();
    // The new token works at the gateway.
    expect((await run("main", ["gateway", "check", "--json"])).json.token).toBe("accepted");
    // The old grant renews only once: with it, the script keeps what it has and does not bother the person.
    writeFileSync(join(scratch, "main", "grant.json"), JSON.stringify(before));
    const second = await run("main", ["ensure", "--json"], { SHIPKEY_RENEW_MINUTES: "100000" });
    expect(second.code).toBe(0);
    expect(second.json.grant.id).toBe(before.id);
    expect(existsSync(join(scratch, "main", "pending.json"))).toBe(false);
    writeFileSync(join(scratch, "main", "grant.json"), JSON.stringify(after));
  });

  test("a new container of an approved environment gets its grant with the environment key", async () => {
    const envKey = readFileSync(join(scratch, "env-key.txt"), "utf8");
    await run("container", ["setup", "--issuer", issuerUrl, "--gateway", gatewayUrl, "--env", "whatever-name"]);
    seen = [];
    const got = await run("container", ["ensure", "--json"], { SHIPKEY_ENV_KEY: envKey });
    expect(got.code).toBe(0);
    expect(got.json.grant).toMatchObject({ env: "ci-box", live: true });
    expect(seen.find((request) => request.path === "/grants")?.headers["x-cloud-env-key"]).toBe(envKey);
    expect(got.out).not.toContain(envKey);
  });

  test("an expired grant asks the person again", async () => {
    const grant = saved("container", "grant.json");
    writeFileSync(join(scratch, "container", "grant.json"), JSON.stringify({ ...grant, expiresAt: new Date(Date.now() - 1000).toISOString() }));
    expect((await run("container", ["status"])).out).toContain("expired; run `ensure`");
    expect((await run("container", ["exec", "--", "node", "-e", "0"])).code).toBe(3);
    expect((await run("container", ["env"])).code).toBe(3);
    const asked = await run("container", ["ensure", "--json"]);
    expect(asked).toMatchObject({ code: 2, json: { status: "pending" } });
  });
});

describe("a request the person does not approve", () => {
  test("a rejection is reported as an answer, and the request is forgotten", async () => {
    await run("rejected", ["setup", "--issuer", issuerUrl, "--env", "stranger"]);
    const asked = await run("rejected", ["request", "--json"]);
    expect(asked.code).toBe(2);
    await decide("reject", asked.json.id, asked.json.code);
    const waited = await run("rejected", ["wait", "--json"]);
    expect(waited).toMatchObject({ code: 1, json: { status: "rejected" } });
    expect(existsSync(join(scratch, "rejected", "pending.json"))).toBe(false);
    expect((await run("rejected", ["wait"])).out).toContain("Nothing waits");
  });

  test("ensure --wait shows the link, waits, and says it still waits", async () => {
    await run("slow", ["setup", "--issuer", issuerUrl, "--env", "slow-box"]);
    const waited = await run("slow", ["ensure", "--wait", "0.3"]);
    expect(waited.code).toBe(2);
    expect(waited.out).toContain("Check code:");
    expect(waited.out).toContain("Still waiting");
    const code = saved("slow", "pending.json").code;
    expect(waited.out.split(code).length - 1).toBe(2);   // the code and the link, once each
  });

  test("an enrolment code is sent with the request; a wrong one is refused by the issuer", async () => {
    await run("enrol", ["setup", "--issuer", issuerUrl, "--env", "new-box"]);
    seen = [];
    const refused = await run("enrol", ["ensure", "--enroll-code", "not-a-real-code", "--json"]);
    expect(seen.find((request) => request.path === "/grants")?.headers["x-cloud-enroll-code"]).toBe("not-a-real-code");
    expect(refused).toMatchObject({ code: 1, json: { error: "enroll_code_invalid" } });
  });

  test("a profile the deployment does not have is refused", async () => {
    await run("profile", ["setup", "--issuer", issuerUrl, "--profile", "nope"]);
    expect((await run("profile", ["ensure", "--json"])).json.error).toBe("unknown_profile");
  });
});

describe("what a review of the first version found", () => {
  async function granted(home: string, env: string, extra: Record<string, string> = {}) {
    await run(home, ["setup", "--issuer", issuerUrl, "--gateway", gatewayUrl, "--env", env]);
    const asked = await run(home, ["ensure", "--json"], extra);
    expect(asked.code).toBe(2);
    await decide("approve", asked.json.id, asked.json.code);
    expect((await run(home, ["wait", "--json"], extra)).code).toBe(0);
    return saved(home, "grant.json");
  }

  test("after a rejection, ensure reports it once instead of asking again by itself", async () => {
    await run("no", ["setup", "--issuer", issuerUrl, "--env", "no-box"]);
    const asked = await run("no", ["ensure", "--json"]);
    await decide("reject", asked.json.id, asked.json.code);
    seen = [];
    const told = await run("no", ["ensure", "--json"]);
    expect(told).toMatchObject({ code: 1, json: { status: "rejected" } });
    expect(seen.some((request) => request.path === "/grants")).toBe(false);
    expect(existsSync(join(scratch, "no", "pending.json"))).toBe(false);
    // Asking again is then a new decision (the person told the agent to).
    const again = await run("no", ["ensure", "--json"]);
    expect(again).toMatchObject({ code: 2, json: { status: "pending" } });
    expect(again.json.id).not.toBe(asked.json.id);
  });

  test("a grant renews under the name the issuer gave it, not the one asked for", async () => {
    // "ci-box" is taken, so the issuer names this environment itself.
    const grant = await granted("dup", "ci-box");
    expect(grant.env).toBe("ci-box-2");
    expect(saved("dup", "config.json").env).toBe("ci-box");
    const renewed = await run("dup", ["ensure", "--json"], { SHIPKEY_RENEW_MINUTES: "100000" });
    expect(renewed.code).toBe(0);
    expect(saved("dup", "grant.json")).toMatchObject({ env: "ci-box-2", renewedFrom: grant.id });
    expect(existsSync(join(scratch, "dup", "pending.json"))).toBe(false);
  });

  test("a grant for one profile is not used, or waited on, for another", async () => {
    const plain = await granted("prof", "prof-box");
    expect(plain.profile).toBeNull();
    expect((await run("prof", ["ensure", "--json"])).code).toBe(0);
    const other = { SHIPKEY_PROFILE: "deploy" };
    expect((await run("prof", ["exec", "--", "node", "-e", "0"], other)).code).toBe(3);
    expect((await run("prof", ["status", "--json"], other)).json).toMatchObject({ profile: "deploy", grant: null });
    const asked = await run("prof", ["ensure", "--json"], other);
    expect(asked).toMatchObject({ code: 2, json: { status: "pending" } });
    expect((await post(issuerUrl, "/approvals/find", { code: asked.json.code })).data).toMatchObject({ profile: "deploy", status: "pending" });
    // Asking for the other profile left the grant that is there alone.
    expect((await run("prof", ["status", "--json"])).json).toMatchObject({ grant: { id: plain.id } });
    await decide("approve", asked.json.id, asked.json.code);
    const got = await run("prof", ["wait", "--json"], other);
    expect(got).toMatchObject({ code: 0, json: { grant: { profile: "deploy", gatewayProviders: ["openai"] } } });
    expect((await run("prof", ["exec", "--", "node", "-e", "0"])).code).toBe(0);
  });
});

describe("approval links the agent comes across", () => {
  test("a deploy that waits: the link, its state, and the owner's decision", async () => {
    const id = await deployAsk("0123456789abcdef0123456789abcdef01234567");
    const line = `Waiting for a passkey approval: ${issuerUrl}/deploy#${id}`;
    const link = await run("main", ["link", line, "--json"]);
    // The printed wait names the issuer: it works where none is set up.
    expect((await run("not-set-up", ["deploy", line])).out).toContain(`wait '${issuerUrl}/deploy#${id}' --timeout 86400`);
    expect(link.json).toEqual({ kind: "deploy", value: id, issuer: issuerUrl, link: `${issuerUrl}/deploy#${id}`, opensIn: "app", opened: null });

    const state = await run("main", ["deploy", line, "--json"]);
    expect(state.code).toBe(2);
    expect(state.json).toMatchObject({ id, status: "pending", rule: "gateway-deploy", repository: "acme/infra", link: `${issuerUrl}/deploy#${id}`, opensIn: "app" });
    const text = await run("main", ["deploy", id]);
    expect(text.out).toContain("waits for the owner's passkey");
    expect(text.out).toContain("Do not look for another way to deploy");
    expect(text.out).toContain(`${issuerUrl}/deploy#${id}`);

    const approving = (async () => {
      await Bun.sleep(300);
      await decideDeploy("approve", id);
    })();
    const waited = await run("main", ["wait", line, "--timeout", "20", "--json"]);
    await approving;
    expect(waited).toMatchObject({ code: 0, json: { status: "approved", decidedBy: "passkey:owner" } });
    expect((await run("main", ["deploy", id])).out).toContain("start it again before then");
  });

  test("a rejected deploy, an unknown one, and what is not a deploy link", async () => {
    const id = await deployAsk("fedcba9876543210fedcba9876543210fedcba98");
    await decideDeploy("reject", id);
    const rejected = await run("main", ["deploy", id]);
    expect(rejected.code).toBe(1);
    expect(rejected.out).toContain("was rejected");
    expect((await run("main", ["deploy", "ca-000000000000000000000000", "--json"])).code).toBe(1);
    expect((await run("main", ["deploy", "ABCD1234"])).code).toBe(2);
  });

  test("a check code or an id alone becomes the configured issuer's link", async () => {
    const byCode = await run("main", ["link", " abcd-2345", "--json"]);
    expect(byCode.json).toMatchObject({ kind: "grant", value: "ABCD-2345", link: `${issuerUrl}/#ABCD-2345`, opensIn: "app" });
    const text = await run("main", ["link", "abcd-2345"]);
    expect(text.out).toContain(`${issuerUrl}/#ABCD-2345`);
    expect(text.out).toContain("█");
    const byId = await run("main", ["link", "ca-0123456789abcdef01234567", "--json"]);
    expect(byId.json.link).toBe(`${issuerUrl}/deploy#ca-0123456789abcdef01234567`);
  });

  test("a link to another issuer is judged by that issuer; without one set up, a bare code is not enough", async () => {
    const other = await run("main", ["link", `${plainUrl}/keys#ABCD2345`, "--json"]);
    expect(other.json).toMatchObject({ kind: "grant", issuer: `${plainUrl}/keys`, link: `${plainUrl}/keys#ABCD2345`, opensIn: "page" });
    const fresh = await run("fresh", ["link", `see ${issuerUrl}/#ABCD2345.`, "--json"]);
    expect(fresh.json).toMatchObject({ link: `${issuerUrl}/#ABCD2345`, opensIn: "app" });
    expect((await run("fresh", ["link", "ABCD2345", "--json"])).json.error).toBe("not_a_link");
    expect((await run("main", ["link", "https://example.com/#top", "--json"])).json.error).toBe("not_a_link");
    expect((await run("main", ["link"])).code).toBe(2);
  });
});

describe("the phone app", () => {
  test("says how to get it and whether this issuer's links open in it", async () => {
    const named = await run("main", ["app", "--json"]);
    expect(named.json).toMatchObject({ install: "https://github.com/chekusu/shipkey-ios", issuerNamesApp: true, apps: [APP_ID] });
    const text = await run("main", ["app"]);
    expect(text.out).toContain("approval links open in the app");
    expect(text.out).toContain("█");
    const plain = await run("plain", ["app"]);
    expect(plain.out).toContain("names no app");
    expect((await run("fresh", ["app"])).out).toContain("No deployment is set up");
  });

  test("a deployment's own install link takes its place, and can be opened", async () => {
    await run("main", ["setup", "--issuer", issuerUrl, "--app-url", "https://testflight.example.com/join/abc"]);
    expect(saved("main", "config.json")).toMatchObject({ gateway: gatewayUrl, env: "ci-box", appUrl: "https://testflight.example.com/join/abc" });
    const opener = join(scratch, "opener.sh");
    const app = await run("main", ["app", "--open", "--json"], { SHIPKEY_OPEN: opener });
    expect(app.json).toMatchObject({ install: "https://testflight.example.com/join/abc", opened: true });
    expect(readFileSync(join(scratch, "opened.txt"), "utf8")).toBe("https://testflight.example.com/join/abc");
    expect((await run("fresh", ["app", "--json"], { SHIPKEY_APP_URL: "https://apps.example.com/shipkey" })).json.install).toBe("https://apps.example.com/shipkey");
  });
});

describe("pairing the app", () => {
  test("prints the issuer's pairing link, which the issuer serves and the app opens", async () => {
    const pair = await run("main", ["pair", "--json"]);
    expect(pair).toMatchObject({ code: 0, json: { kind: "pair", issuer: issuerUrl, link: `${issuerUrl}/pair`, opensIn: "app" } });
    expect(parseLink(pair.json.link, { loopback: true })).toMatchObject({ kind: "pair", api: issuerUrl });
    const page = await realFetch(pair.json.link);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const text = await run("main", ["pair"]);
    expect(text.out).toContain(`${issuerUrl}/pair\n`);
    expect(text.out).toContain("every decision still needs the passkey");
    expect(text.out).toContain("█");
    // Under a base path, and through `link`.
    expect((await run("plain", ["pair", "--json"])).json).toMatchObject({ link: `${plainUrl}/keys/pair`, opensIn: "page" });
    expect((await run("main", ["link", `open ${issuerUrl}/pair`, "--json"])).json).toMatchObject({ kind: "pair", value: null, link: `${issuerUrl}/pair`, opensIn: "app" });
  });

  test("an issuer without a pairing page says so; no issuer, no link", async () => {
    const old = await run("old", ["pair", "--json"], { SHIPKEY_ISSUER: strayUrl });
    expect(old).toMatchObject({ code: 1, json: { error: "no_pairing" } });
    expect((await run("fresh", ["pair", "--json"])).json.error).toBe("not_set_up");
  });
});

describe("key pools", () => {
  const home = "pools";
  // The owner on the provisioner's approval page: finds the change by its check code and signs it.
  async function decidePool(action: "approve" | "reject", code: string) {
    const options = await post(`${issuerUrl}/provision`, "/actions/options", { action, code });
    expect(options.status).toBe(200);
    const done = await post(`${issuerUrl}/provision`, "/actions/act", { action, code, credential: await owner.sign(options.data.publicKey.challenge) });
    expect(done.status).toBe(200);
    return done.data;
  }

  test("setup takes the provisioner; pools need a live grant", async () => {
    // A real issuer names its provisioner in shipkey.json (https only, on its own origin); this one runs on http.
    expect((await run(home, ["setup", "--issuer", issuerUrl, "--json"])).json.provisioner).toBeNull();
    const set = await run(home, ["setup", "--issuer", issuerUrl, "--gateway", gatewayUrl, "--env", "pool-box", "--provisioner", `${issuerUrl}/provision`, "--json"]);
    expect(set.json.provisioner).toBe(`${issuerUrl}/provision`);
    expect((await run(home, ["pool", "list", "--json"])).json.error).toBe("no_grant");
    const asked = await run(home, ["ensure", "--json"]);
    await decide("approve", asked.json.id, asked.json.code);
    expect((await run(home, ["wait", "--json"])).code).toBe(0);
  });

  test("an agent proposes a member, the owner approves it, and the signed pools reach the gateway's store", async () => {
    expect((await run(home, ["pool", "list"])).out).toContain("No pools yet");
    // A proxy that replaces Authorization on the issuer's host (as in our cloud environments) does not stop it.
    expect(seenPool.at(-1)?.["x-shipkey-token"]).toMatch(/^sk1\./);
    const proposed = await run(home, ["pool", "add", "--pool", "openai-test", "--provider", "openai", "--origin", "test", "--id", "gift-1",
      "--secret", "OPENAI_GIFT_1", "--kind", "credit", "--expires", "2099-01-31", "--credit", "100 USD", "--terms", "https://openai.com/policies checked 2026-12-04", "--json"]);
    expect(proposed.code).toBe(2);
    expect(proposed.json).toMatchObject({ status: "pending", change: { op: "add", pool: "openai-test", member: { id: "gift-1", kind: "credit", creditExpires: "2099-01-31" } } });
    expect(proposed.json.link).toBe(`${issuerUrl}/provision/#${proposed.json.code}`);
    expect(poolStore.size).toBe(0);
    expect((await run(home, ["pool", "status", "--json"])).json).toMatchObject({ id: proposed.json.id, status: "pending" });

    const waiting = run(home, ["pool", "wait", proposed.json.id, "--timeout", "10", "--json"]);
    await Bun.sleep(300);
    await decidePool("approve", proposed.json.code);
    const waited = await waiting;
    expect(waited).toMatchObject({ code: 0, json: { status: "approved", version: 1 } });
    const doc = await verifyPoolDocument(poolStore.get("pools")!, [poolSigning.x]);
    expect(doc!.pools["openai-test"]).toEqual({ provider: "openai", origin: "test", members: [{ id: "gift-1", secret: "OPENAI_GIFT_1", kind: "credit", creditExpires: "2099-01-31" }] });

    const listed = await run(home, ["pool", "list"]);
    expect(listed.out).toContain("openai-test: openai, test");
    expect(listed.out).toContain("gift-1");
    expect(listed.out).toContain("credit 100 USD");
    expect(listed.out).toContain("terms: https://openai.com/policies");
    // The agent never holds a provider key: only the name of the gateway's secret.
    expect(listed.out).not.toContain(REAL_OPENAI_KEY);
  });

  test("set pauses and clears fields, remove takes a member out; each waits for the passkey", async () => {
    const paused = await run(home, ["pool", "set", "--pool", "openai-test", "--id", "gift-1", "--pause", "--clear", "expires", "--kind", "paid", "--json"]);
    expect(paused.json.change).toEqual({ op: "set", pool: "openai-test", member: "gift-1", fields: { kind: "paid", paused: true, creditExpires: null } });
    await decidePool("approve", paused.json.code);
    expect((await run(home, ["pool", "list", "--json"])).json.pools["openai-test"].members[0]).toMatchObject({ kind: "paid", paused: true });
    const text = await run(home, ["pool", "remove", "--pool", "openai-test", "--id", "gift-1"]);
    expect(text.code).toBe(2);
    expect(text.out).toContain("remove gift-1 from openai-test");
    expect(text.out).toContain("/provision/#");
    const removed = (await run(home, ["pool", "status", "--json"])).json;
    const code = text.out.match(/Check code: (\S+)/)![1];
    await decidePool("reject", code);
    expect((await run(home, ["pool", "status", removed.id])).code).toBe(1);
    expect((await run(home, ["pool", "list", "--json"])).json.pools["openai-test"].members).toHaveLength(1);
  });

  test("the provisioner's refusals come back as they are, and bad flags never leave this machine", async () => {
    const prod = await run(home, ["pool", "add", "--pool", "openai-test", "--provider", "openai", "--origin", "test", "--id", "y", "--secret", "PROVISION_SIGNING_KEY", "--kind", "paid", "--json"]);
    expect(prod).toMatchObject({ code: 1, json: { error: "secret_not_offered" } });
    // Test and production keys never share a pool, nor one secret two origins.
    const second = await run(home, ["pool", "add", "--pool", "openai-other", "--provider", "openai", "--origin", "test", "--id", "y", "--secret", "OPENAI_GIFT_1", "--kind", "paid", "--json"]);
    expect(second.json.error).toBe("pool_invalid");
    const crossed = await run(home, ["pool", "add", "--pool", "openai-prod", "--provider", "openai", "--origin", "prod", "--id", "y", "--secret", "OPENAI_GIFT_1", "--kind", "paid", "--json"]);
    expect(crossed.json.error).toBe("pool_invalid");
    expect((await run(home, ["pool", "add", "--pool", "x", "--provider", "openai", "--origin", "staging", "--id", "y", "--secret", "S", "--kind", "paid"])).code).toBe(2);
    expect((await run(home, ["pool", "add", "--pool", "x", "--provider", "openai", "--origin", "test", "--id", "y", "--secret", "S"])).code).toBe(2);
    expect((await run(home, ["pool", "set", "--pool", "x", "--id", "y", "--secret", "OTHER"])).code).toBe(2);
    expect((await run(home, ["pool", "set", "--pool", "x", "--id", "y"])).code).toBe(2);
    expect((await run(home, ["pool", "nonsense"])).code).toBe(2);
    expect((await run("main", ["pool", "list", "--json"], { SHIPKEY_ISSUER: `${plainUrl}/keys` })).json.error).toBe("no_provisioner");
  });
});

describe("the environment's own settings", () => {
  test("SHIPKEY_ISSUER and SHIPKEY_GATEWAY work without setup, and do not borrow another issuer's grant", async () => {
    const status = await run("main", ["status", "--json"], { SHIPKEY_ISSUER: `${plainUrl}/keys`, SHIPKEY_ENV: "from-env" });
    expect(status.json).toMatchObject({ issuer: `${plainUrl}/keys`, gateway: null, env: "from-env", grant: null, pending: null });
    const asked = await run("envonly", ["ensure", "--json"], { SHIPKEY_ISSUER: `${plainUrl}/keys`, SHIPKEY_GATEWAY: gatewayUrl, SHIPKEY_ENV: "from-env" });
    expect(asked).toMatchObject({ code: 2, json: { env: "from-env", opensIn: "page" } });
    expect(asked.json.link).toBe(`${plainUrl}/keys#${asked.json.code}`);
    expect((await run("envonly", ["status"], { SHIPKEY_ISSUER: "http://issuer.example.com" })).code).toBe(1);
  });

  test("setting up another issuer drops the old one's grant", async () => {
    expect(existsSync(join(scratch, "container", "pending.json"))).toBe(true);
    await run("container", ["setup", "--issuer", plainUrl]);
    expect(existsSync(join(scratch, "container", "grant.json"))).toBe(false);
    expect(existsSync(join(scratch, "container", "pending.json"))).toBe(false);
  });

  test("forget drops the local grant", async () => {
    expect((await run("main", ["forget", "--json"])).json).toEqual({ ok: true });
    expect(existsSync(join(scratch, "main", "grant.json"))).toBe(false);
    expect((await run("main", ["status", "--json"])).json.grant).toBeNull();
    expect((await run("main", ["exec", "--", "node", "-e", "0"])).code).toBe(3);
  });

  test("an issuer that cannot be reached is said plainly", async () => {
    const down = await run("down", ["ensure", "--json"], { SHIPKEY_ISSUER: "http://127.0.0.1:9" });
    expect(down).toMatchObject({ code: 1, json: { error: "unreachable" } });
  });
});

describe("why the agent asks, and capabilities", () => {
  let grantId: string;

  test("ensure --why puts the reason in front of the owner; why adds it to what waits", async () => {
    await run("caps", ["setup", "--issuer", issuerUrl, "--gateway", gatewayUrl, "--env", "caps-box"]);
    const asked = await run("caps", ["ensure", "--json", "--why", "build the mail digest", "--capabilities", "dns.read"]);
    expect(asked.code).toBe(2);
    grantId = asked.json.id;
    const found = await post(issuerUrl, "/approvals/find", { code: asked.json.code });
    expect(found.data).toMatchObject({ id: grantId, why: "build the mail digest" });
    expect((await run("caps", ["ensure", "--capabilities", "Not A Name"])).code).toBe(2);
    const told = await run("caps", ["why", "--json", "send", "the", "weekly", "digest"]);
    expect(told.code).toBe(0);
    expect(told.json.told).toEqual([{ id: grantId, capability: null, ok: true, error: null }]);
    expect((await post(issuerUrl, "/approvals/find", { code: asked.json.code })).data.why).toBe("send the weekly digest");
    expect(saved("caps", "why.json").why).toBe("send the weekly digest");
    expect((await run("caps", ["why"])).code).toBe(2);
    await decide("approve", grantId, asked.json.code);
    expect((await run("caps", ["wait", "--json"])).json.grant.live).toBe(true);
  });

  test("need sends the task and the amount as fields, and refuses an amount it cannot read", async () => {
    const paid = ["need", "mail.send", "--why", "six shots", "--title", "Render test", "--json"];
    for (const bad of [["--max-usd", "eight"], ["--services", "fal"], ["--estimate-usd", "5"]]) {
      expect((await run("caps", [...paid, ...bad])).code).toBe(2);
    }
    expect(existsSync(join(scratch, "caps", "caps", "waiting", "mail.send.json"))).toBe(false);
  });

  test("need asks for a capability with its reason; exec --cap uses it once the owner approved", async () => {
    // No reason of its own (the one `why` saved is the grant's): nothing leaves this machine.
    const bare = await run("caps", ["need", "mail.send"]);
    expect(bare.code).toBe(2);
    expect(bare.err).toContain("--why");
    expect(existsSync(join(scratch, "caps", "caps", "waiting", "mail.send.json"))).toBe(false);
    expect((await run("caps", ["exec", "--cap", "mail.send", "--", "node", "-e", "0"])).code).toBe(3);
    const asked = await run("caps", ["need", "mail.send", "--why", "send the digest to subscribers",
      "--title", "Weekly digest", "--max-usd", "$2", "--estimate-usd", "0.5", "--services", "mail, openai", "--json"]);
    expect(asked).toMatchObject({ code: 2, json: { capability: "mail.send", status: "pending", opensIn: "app" } });
    expect(asked.json.link).toBe(`${issuerUrl}/#${asked.json.code}`);
    const found = await post(issuerUrl, "/approvals/find", { code: asked.json.code });
    expect(found.data).toMatchObject({
      why: "send the digest to subscribers", capability: { name: "mail.send" },
      title: "Weekly digest", spend: { limitUsd: 2, estimateUsd: 0.5, services: ["mail", "openai"] }
    });
    expect((await run("caps", ["status", "--json"])).json.capabilities.waiting).toEqual([{ name: "mail.send", id: asked.json.id, code: asked.json.code, link: asked.json.link }]);
    expect((await run("caps", ["need", "mail.send", "--json"])).json).toMatchObject({ status: "pending", id: asked.json.id });
    expect((await run("caps", ["need", "mail.send"])).out).toContain("wait mail.send --timeout 86400");
    // The agent waits in the background; the owner's decision ends it, and it says how to go on.
    const waiting = run("caps", ["wait", asked.json.link, "--timeout", "20", "--json"]);
    await Bun.sleep(300);
    await decide("approve", asked.json.id, asked.json.code);
    expect(await waiting).toMatchObject({ code: 0, json: { capability: "mail.send", status: "held" } });
    const held = await run("caps", ["need", "mail.send", "--json"]);
    expect(held).toMatchObject({ code: 0, json: { status: "held", in: "capability" } });
    expect(mode(join(scratch, "caps", "caps", "held", "mail.send.json"))).toBe(0o600);
    const used = await run("caps", ["exec", "--cap", "mail.send", "--service", "mail", "--", "node", "-e", "console.log(process.env.MAIL_TOKEN)"]);
    expect(used).toMatchObject({ code: 0 });
    expect(used.out.trim()).toBe("mail-value");
    expect((await run("caps", ["status"])).out).toContain("Capability mail.send: held for");
  });

  test("a capability the issuer does not have, and one asked without a grant", async () => {
    const unknown = await run("caps", ["need", "no.such", "--why", "x", "--json"]);
    expect(unknown).toMatchObject({ code: 1, json: { error: "unknown_capability" } });
    await run("caps-none", ["setup", "--issuer", issuerUrl, "--env", "caps-none"]);
    expect((await run("caps-none", ["need", "mail.send", "--why", "x"])).code).toBe(3);
    expect((await run("caps-none", ["need", "Bad Name", "--why", "x"])).code).toBe(2);
  });

  test("a rejected capability is an answer", async () => {
    const asked = await run("caps", ["need", "dns.read", "--why", "check the records", "--json"]);
    expect(asked.code).toBe(2);
    await decide("reject", asked.json.id, asked.json.code);
    const answer = await run("caps", ["wait", asked.json.code.replace("-", ""), "--json"]);
    expect(await run("caps", ["wait", asked.json.link, "--json"])).toMatchObject({ code: 1, json: { error: "nothing_waits" } });
    expect(answer).toMatchObject({ code: 1, json: { status: "rejected" } });
    expect(existsSync(join(scratch, "caps", "caps", "waiting", "dns.read.json"))).toBe(false);
    // Waiting never asks: with nothing waiting it says so.
    expect(await run("caps", ["wait", "dns.read", "--json"])).toMatchObject({ code: 1, json: { error: "nothing_waits" } });
  });

  test("SHIPKEY_ENV_KEY_FILE gives a new container its environment key", async () => {
    const envKey = readFileSync(join(scratch, "env-key.txt"), "utf8");
    const keyFile = join(scratch, "env-key-file");
    writeFileSync(keyFile, `${envKey}\n`);
    seen = [];
    const got = await run("keyfile", ["ensure", "--json"], { SHIPKEY_ISSUER: issuerUrl, SHIPKEY_GATEWAY: gatewayUrl, SHIPKEY_ENV_KEY_FILE: keyFile });
    expect(got.code).toBe(0);
    expect(seen.find((request) => request.path === "/grants")?.headers["x-cloud-env-key"]).toBe(envKey);
  });
});

describe("a cloud environment's setup", () => {
  const SCRIPT_BODY = readFileSync(SCRIPT, "utf8");
  const QR_BODY = readFileSync(join(import.meta.dir, "../skills/shipkey/qr.mjs"), "utf8");
  const REF = "0123456789abcdef0123456789abcdef01234567";
  let source: string;
  const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

  beforeAll(() => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/commits/main") return Response.json({ sha: REF });
      if (path === `/raw/${REF}/plugins/shipkey/skills/shipkey/shipkey-agent.mjs`) return new Response(SCRIPT_BODY);
      if (path === `/raw/${REF}/plugins/shipkey/skills/shipkey/qr.mjs`) return new Response(QR_BODY);
      return new Response("no", { status: 404 });
    } });
    servers.push(server);
    source = `http://127.0.0.1:${server.port}`;
  });

  const plan = (home: string, args: string[]) => run(home, ["cloud-setup", ...args], { SHIPKEY_PLUGIN_RAW: `${source}/raw`, SHIPKEY_PLUGIN_API: `${source}/api` });

  test("pins the script by commit and sha256, and names this deployment", async () => {
    const done = await plan("main", ["--platform", "claude", "--json"]);
    expect(done.code).toBe(0);
    expect(done.json.ref).toBe(REF);
    expect(done.json.files["shipkey-agent.mjs"].sha256).toBe(sha(SCRIPT_BODY));
    expect(done.json.settings).toEqual({ SHIPKEY_ISSUER: issuerUrl, SHIPKEY_GATEWAY: gatewayUrl, SHIPKEY_ENV: "claude-cloud" });
    expect(done.json.hosts).toEqual([new URL(issuerUrl).host, new URL(gatewayUrl).host]);
    const setup = done.json.steps[0].body;
    expect(setup).toContain(`ref=${REF}`);
    expect(setup).toContain(`echo "${sha(QR_BODY)}  $dir/qr.mjs.part" | sha256sum -c --status`);
    expect(setup).toContain("~/.claude/CLAUDE.md");
    expect(done.json.steps.map((step: any) => step.title)).toContain("Network secret (the environment key)");
  });

  test("the install it prints works, and refuses a file that does not match", async () => {
    const done = await plan("main", ["--platform", "generic", "--json", "--env", "box-one"]);
    const target = mkdtempSync(join(tmpdir(), "shipkey-install-"));
    // Not root here (or root with /usr/local/bin): run it with a bin that is not writable, so it goes to ~/.local/bin.
    const install = done.json.steps[0].body.replace("bin=/usr/local/bin", `bin=${join(target, "readonly")}`);
    // Asynchronously: the files come from a server in this process.
    const sh = async (script: string, home: string) => {
      const child = Bun.spawn(["bash", "-c", script], { env: { PATH: process.env.PATH ?? "", HOME: home }, stdout: "pipe", stderr: "pipe" });
      const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      return { err, code };
    };
    expect((await sh(install, target)).code).toBe(0);
    const installed = Bun.spawnSync([join(target, ".local/bin/shipkey-agent"), "--version"], { env: { PATH: process.env.PATH ?? "" } });
    expect(installed.stdout.toString().trim()).toMatch(/^\d+\.\d+\.\d+$/);
    // Its directory was not on PATH: a login shell finds it all the same.
    expect(readFileSync(join(target, ".profile"), "utf8")).toContain(`export PATH="${join(target, ".local/bin")}:$PATH"  # shipkey-agent PATH`);
    const elsewhere = mkdtempSync(join(tmpdir(), "shipkey-bad-"));
    const broken = await sh(install.replace(sha(QR_BODY), "0".repeat(64)).replace(join(target, "readonly"), join(elsewhere, "readonly")), elsewhere);
    expect(broken.code).toBe(0);
    expect(broken.err).toContain("not installed");
    expect(existsSync(join(elsewhere, ".local/bin/shipkey-agent"))).toBe(false);
    rmSync(elsewhere, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  });

  test("every platform says where each piece goes; bad input is refused", async () => {
    for (const platform of ["claude", "codex", "cursor", "copilot", "generic"]) {
      const done = await plan("main", ["--platform", platform]);
      expect(done.code).toBe(0);
      expect(done.out).toContain("shipkey-agent ensure --why");
      expect(done.out).toContain("sha256sum -c");
    }
    expect((await plan("main", ["--platform", "nowhere"])).code).toBe(2);
    expect((await plan("main", ["--ref", "main"])).code).toBe(2);
    expect((await plan("fresh-cloud", ["--platform", "cursor", "--json"])).json.settings.SHIPKEY_ISSUER).toBe("https://<your issuer>");
  });

  test("an environment variable that names the address given to setup keeps what setup learned", async () => {
    const status = await run("main", ["status", "--json"], { SHIPKEY_ISSUER: `${issuerUrl}/` });
    expect(status.json).toMatchObject({ issuer: issuerUrl, name: "Test keys" });
  });
});
