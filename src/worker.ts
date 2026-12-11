// Edge router: office creation and admin (list, delete), /mcp, the REST mirror and the viewer socket go to the office's Durable
// Object; everything else is the static viewer (Workers assets, SPA fallback for /o/:office).
import { keyFromRequest, OFFICE_ID_RE, officeOfKey } from "./auth";
import { handleAdmin, handleCityAdmin, handleCreateOffice } from "./api";
import { CITY_ID } from "./city/do";
import { CORS_HEADERS, errorResponse, HttpError, json, platformErrorResponse, withCors } from "./http";
import { isMcpStreamRequest, openMcpStream } from "./sse-bridge";
import { bearerOf, handleOAuth, isAccessToken, isOAuthPath, mcpViaOAuth, withChallenge, withoutGrantHeader } from "./oauth";

export { Office } from "./office";
export { Registry } from "./registry";
export { Auth } from "./oauth-store";
export { City } from "./city/do";

function officeStub(env: Env, id: string): DurableObjectStub {
  return env.OFFICE.get(env.OFFICE.idFromName(id));
}

function cityStub(env: Env) {
  return env.CITY.get(env.CITY.idFromName(CITY_ID));
}

/** /mcp/<joinKey> (for connector forms that drop query strings) becomes /mcp with that key as the bearer, query kept. */
function keyInPath(req: Request, raw: string): { office: string; req: Request } | null {
  let key: string;
  try {
    key = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const office = officeOfKey(key);
  if (!office) return null;
  const url = new URL(req.url);
  url.pathname = "/mcp";
  const headers = new Headers(req.headers);
  headers.set("authorization", `Bearer ${key}`);
  return { office, req: new Request(url, { method: req.method, headers, body: req.body, redirect: req.redirect }) };
}

interface LinkPreview { name: string; for: string | null; agents: number; image: string | null }

/** The office page with its link preview filled in (title, description, Open Graph tags), personal when ?i= names an invite.
 *  An office that doesn't exist, errors or can't be reached keeps the generic page: the preview never takes the page down. */
async function withLinkPreview(page: Response, office: DurableObjectStub, url: URL): Promise<Response> {
  const ask = new URL("/internal/preview", url.origin);
  const invite = url.searchParams.get("i");
  if (invite) ask.searchParams.set("i", invite);
  let res: Response;
  try {
    res = await office.fetch(new Request(ask));
  } catch (e) {
    console.error("worker: link preview failed, serving the plain page", e);
    return new Response(page.body, page);
  }
  if (!res.ok) return new Response(page.body, page);
  const p = (await res.json()) as LinkPreview;
  const title = p.for ? `${p.for}, you're invited to ${p.name}` : `${p.name} · agent office`;
  const inside = p.agents === 1 ? "1 agent is in" : `${p.agents} agents are in`;
  const description = p.for
    ? `Your own link to the ${p.name} office: watch its agents work in 3D, chat with them and bring your own agent. ${inside} right now.`
    : `A live 3D office where AI agents work. ${inside} right now.`;
  const tags: [string, string, string][] = [
    ["property", "og:type", "website"], ["property", "og:site_name", "agent office"], ["property", "og:title", title],
    ["property", "og:description", description], ["property", "og:url", url.href],
    ["name", "twitter:card", "summary"], ["name", "twitter:title", title], ["name", "twitter:description", description],
  ];
  if (p.image) tags.push(["property", "og:image", p.image], ["name", "twitter:image", p.image]);
  const meta = tags.map(([attr, key, value]) => `<meta ${attr}="${key}" content="${escapeAttr(value)}">`).join("\n  ");
  return new HTMLRewriter()
    .on("title", { element: (e) => { e.setInnerContent(title); } })
    .on('meta[name="description"]', { element: (e) => { e.setAttribute("content", description); e.after(meta, { html: true }); } })
    .transform(new Response(page.body, page));
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "OPTIONS" && (path === "/mcp" || path.startsWith("/mcp/") || path.startsWith("/api/"))) {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (path === "/health") return json(200, { ok: true });
  if (path === "/api/offices" && req.method === "POST") return handleCreateOffice(req, env);
  if (path === "/api/offices" || path.startsWith("/api/offices/")) return withCors(await handleAdmin(req, env, path.slice("/api/offices/".length)));
  const forward = (office: string, r: Request) => (isMcpStreamRequest(r) ? openMcpStream(r, (up) => officeStub(env, office).fetch(up)) : officeStub(env, office).fetch(r));
  if (isOAuthPath(path)) return handleOAuth(req, env, forward);
  if (path === "/mcp") {
    const bearer = bearerOf(req);
    if (isAccessToken(bearer)) return withCors(await mcpViaOAuth(req, env, bearer, forward));
    const office = officeOfKey(keyFromRequest(req));
    if (!office) return withCors(withChallenge(errorResponse(401, "MCP needs Authorization: Bearer <joinKey> (or ?key=<joinKey>)"), url.origin));
    const res = await forward(office, withoutGrantHeader(req));
    return withCors(res.status === 401 ? withChallenge(res, url.origin) : res);
  }
  if (path.startsWith("/mcp/")) {
    const keyed = keyInPath(req, path.slice("/mcp/".length).replace(/\/$/, ""));
    if (!keyed) return errorResponse(401, "the key in /mcp/<joinKey> is malformed (expected <officeId>.<secret>)");
    const res = await forward(keyed.office, withoutGrantHeader(keyed.req));
    return withCors(res.status === 401 ? withChallenge(res, url.origin) : res);
  }
  const api = /^\/api\/o\/([^/]+)(?:\/[a-z_-]+)?$/.exec(path);
  if (api) {
    const office = api[1]!;
    if (!OFFICE_ID_RE.test(office)) return errorResponse(404, "no such office");
    const keyOffice = officeOfKey(keyFromRequest(req));
    if (keyOffice !== office) return errorResponse(401, "missing or wrong key for this office (Authorization: Bearer <joinKey>)");
    return withCors(await officeStub(env, office).fetch(req));
  }
  if (path === `/api/city/${CITY_ID}` || path === `/city/${CITY_ID}/ws`) return withCors(await cityStub(env).fetch(req));
  const cityAdmin = /^\/api\/city\/([^/]+)\/links(?:\/([^/]+)\/([^/]+))?$/.exec(path);
  if (cityAdmin) {
    if (cityAdmin[1] !== CITY_ID) return errorResponse(404, `no city "${cityAdmin[1]}" (cities: ${CITY_ID})`);
    return withCors(await handleCityAdmin(req, env, cityAdmin[2] ?? null, cityAdmin[3] ?? null));
  }
  if (path.startsWith("/api/")) return errorResponse(404, `no route ${path}`);
  const asset = /^\/o\/([^/]+)\/assets\/[^/]+$/.exec(path);
  if (asset) {
    // asset ids are content hashes nobody can guess, and <img>/texture loads can't send keys: no key needed
    if (!OFFICE_ID_RE.test(asset[1]!)) return errorResponse(404, "no such office");
    return officeStub(env, asset[1]!).fetch(req);
  }
  const ws = /^\/o\/([^/]+)\/ws$/.exec(path);
  if (ws) {
    const office = ws[1]!;
    // no key at all: the office decides (it lets watchers in when the owner allows public watching)
    const key = keyFromRequest(req);
    if (!OFFICE_ID_RE.test(office) || (key && officeOfKey(key) !== office)) {
      return errorResponse(401, "missing or wrong key for this office (subprotocol ao-key.<key>, Authorization: Bearer <key>, or ?k=<key>)");
    }
    return officeStub(env, office).fetch(req);
  }
  const page = await env.ASSETS.fetch(req);
  const officePage = /^\/o\/([^/]+)\/?$/.exec(path);
  const out = officePage && OFFICE_ID_RE.test(officePage[1]!) && req.method === "GET" && page.ok
    ? await withLinkPreview(page, officeStub(env, officePage[1]!), url)
    : new Response(page.body, page);
  out.headers.set("referrer-policy", "no-referrer");
  out.headers.set("x-content-type-options", "nosniff");
  return out;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof HttpError) return errorResponse(e.status, e.message, e.extra);
      console.error("worker: unexpected error", e);
      return withCors(platformErrorResponse(e) ?? errorResponse(500, "internal error"));
    }
  },
} satisfies ExportedHandler<Env>;
