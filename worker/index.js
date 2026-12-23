// 大改审核页 Worker：只有空壳页面和校验代码。审核内容、串摘要只在 D1，由本机脚本用签名请求写入。
// 不打印任何请求内容；访问串、令牌只出现在 POST 请求体里。
import { APP_JS, CSS, DISABLED_HTML, INDEX_HTML } from "./page.js";

// 可改的常量（依据：需求卡 v6）
const CODE_TTL_MS = 24 * 3600 * 1000; // 访问串 24 小时
const SESSION_TTL_MS = 60 * 60 * 1000; // 会话固定 60 分钟，不续期
const MAX_FAILS = 5;
const MAX_COMMENT = 500; // 每项修改意见字数
const MAX_ITEMS = 30; // 每份项数
const SIGN_WINDOW_MS = 5 * 60 * 1000; // 管理请求时间戳允许的偏差
const MAX_BODY = 1024 * 1024;

const DENY = "无法打开，请联系萧何";
const VERDICTS = ["pass", "reject", "revise"];
const HEX = /^[0-9a-f]+$/;
const enc = new TextEncoder();

const HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const reply = (status, body, type) =>
  new Response(type ? body : JSON.stringify(body), {
    status,
    headers: { ...HEADERS, "Content-Type": type || "application/json; charset=utf-8" },
  });
const deny = () => reply(403, { error: DENY });

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** 两个等长十六进制摘要的常量时间比较。 */
function sameDigest(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const parse = (text) => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** 过期：串过了 24 小时，且没有仍在 60 分钟内的会话。 */
const isExpired = (d, now) =>
  d.expires_at !== null &&
  now >= d.expires_at &&
  (d.status === "issued" || d.status === "locked" || (d.status === "opened" && now >= (d.token_expires ?? 0)));

// ---------- 主公侧 ----------
async function open(db, body) {
  const now = Date.now();
  const id = typeof body?.doc_id === "string" ? body.doc_id.slice(0, 100) : "";
  const code = typeof body?.code === "string" ? body.code.slice(0, 100) : "";
  const d = await db.prepare("SELECT status, salt, digest, expires_at FROM docs WHERE doc_id = ?").bind(id).first();
  // 编号不存在或没有可用的串时也照样算一次摘要，回应和耗时不区分原因
  const got = await sha256(`${d?.salt ?? "0".repeat(32)}:${code}`);
  const match = sameDigest(got, d?.digest ?? "0".repeat(64));
  if (!d || d.status !== "issued" || !d.digest || now >= d.expires_at) return deny();
  if (!match) {
    await db
      .prepare(
        `UPDATE docs SET fails = fails + 1,
           status = CASE WHEN fails + 1 >= ?1 THEN 'locked' ELSE status END,
           salt = CASE WHEN fails + 1 >= ?1 THEN NULL ELSE salt END,
           digest = CASE WHEN fails + 1 >= ?1 THEN NULL ELSE digest END
         WHERE doc_id = ?2 AND status = 'issued' AND digest = ?3`,
      )
      .bind(MAX_FAILS, id, d.digest)
      .run();
    return deny();
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const until = now + SESSION_TTL_MS;
  // 核销和发令牌是同一条带条件的 UPDATE：并发时只有一个能成
  const r = await db
    .prepare(
      `UPDATE docs SET status = 'opened', salt = NULL, digest = NULL, token_digest = ?1, token_expires = ?2, opened_at = ?3
       WHERE doc_id = ?4 AND status = 'issued' AND digest = ?5 AND fails < ?6 AND expires_at > ?3 AND has_content = 1`,
    )
    .bind(await sha256(token), until, now, id, d.digest, MAX_FAILS)
    .run();
  if (r.meta.changes !== 1) return deny();
  const [doc, items] = await db.batch([
    db.prepare("SELECT title, intro FROM docs WHERE doc_id = ?").bind(id),
    db.prepare("SELECT seq, title, body FROM items WHERE doc_id = ? ORDER BY seq").bind(id),
  ]);
  return reply(200, {
    token,
    session_seconds: SESSION_TTL_MS / 1000,
    max_comment: MAX_COMMENT,
    title: doc.results[0]?.title ?? "",
    intro: doc.results[0]?.intro ?? "",
    items: items.results,
  });
}

/** 逐项校验；返回 null 表示合格。只回序号和原因类别。 */
function checkItems(items, count) {
  const bad = { missing: [], no_comment: [], too_long: [], invalid: [] };
  const seen = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    const seq = Number.isInteger(it?.seq) ? it.seq : 0;
    if (seq < 1 || seq > count || seen.has(seq)) {
      bad.invalid.push(seq);
      continue;
    }
    seen.add(seq);
    const v = it.verdict;
    const has = it.comment !== undefined && it.comment !== null && it.comment !== "";
    if (v === undefined || v === null || v === "") bad.missing.push(seq);
    else if (!VERDICTS.includes(v) || (has && typeof it.comment !== "string") || (v !== "revise" && has)) bad.invalid.push(seq);
    else if (v === "revise") {
      if (!has || !it.comment.trim()) bad.no_comment.push(seq);
      else if ([...it.comment].length > MAX_COMMENT) bad.too_long.push(seq);
    }
  }
  for (let s = 1; s <= count; s++) if (!seen.has(s)) bad.missing.push(s);
  bad.missing.sort((a, b) => a - b);
  return Object.values(bad).some((l) => l.length) ? bad : null;
}

async function decide(db, body) {
  const now = Date.now();
  const token = typeof body?.token === "string" ? body.token : "";
  if (token.length !== 64 || !HEX.test(token)) return deny();
  const td = await sha256(token);
  const d = await db
    .prepare("SELECT doc_id, item_count FROM docs WHERE token_digest = ? AND status = 'opened' AND token_expires > ?")
    .bind(td, now)
    .first();
  if (!d) return deny();
  const bad = checkItems(body.items, d.item_count);
  if (bad) return reply(422, bad); // 不写记录、不删内容、不消耗令牌
  // 一个事务：每条都以“令牌仍未用”为条件；最后一条才把令牌用掉
  const live = "EXISTS (SELECT 1 FROM docs WHERE doc_id = ?1 AND status = 'opened' AND token_digest = ?2 AND token_expires > ?3)";
  const stmts = body.items.map((it) =>
    db
      .prepare(`UPDATE items SET verdict = ?4, comment = ?5, title = NULL, body = NULL WHERE doc_id = ?1 AND seq = ?6 AND ${live}`)
      .bind(d.doc_id, td, now, it.verdict, it.verdict === "revise" ? it.comment : null, it.seq),
  );
  stmts.push(
    db
      .prepare(
        `UPDATE docs SET status = 'decided', decided_at = ?3, title = NULL, intro = NULL, has_content = 0,
           salt = NULL, digest = NULL, token_digest = NULL, token_expires = NULL
         WHERE doc_id = ?1 AND status = 'opened' AND token_digest = ?2 AND token_expires > ?3`,
      )
      .bind(d.doc_id, td, now),
  );
  const res = await db.batch(stmts);
  if (res[res.length - 1].meta.changes !== 1) return deny();
  return reply(200, { ok: true });
}

// ---------- 管理侧（验签） ----------
async function verified(request, env, path, text) {
  const ts = request.headers.get("X-Timestamp") || "";
  const nonce = request.headers.get("X-Nonce") || "";
  const sig = request.headers.get("X-Signature") || "";
  if (!/^\d{13}$/.test(ts) || nonce.length !== 32 || !HEX.test(nonce) || !env.ADMIN_PUBLIC_KEY) return false;
  const now = Date.now();
  if (Math.abs(now - Number(ts)) > SIGN_WINDOW_MS) return false;
  try {
    const key = await crypto.subtle.importKey("raw", unb64(env.ADMIN_PUBLIC_KEY), { name: "Ed25519" }, false, ["verify"]);
    const msg = enc.encode(["rules-review-v1", "POST", path, ts, nonce, await sha256(text)].join("\n"));
    if (!(await crypto.subtle.verify({ name: "Ed25519" }, key, unb64(sig), msg))) return false;
  } catch {
    return false;
  }
  // 随机数只在验签通过后登记；已登记过的就是重放
  const [, ins] = await env.DB.batch([
    env.DB.prepare("DELETE FROM nonces WHERE seen_at < ?").bind(now - 3 * SIGN_WINDOW_MS),
    env.DB.prepare("INSERT OR IGNORE INTO nonces (nonce, seen_at) VALUES (?, ?)").bind(nonce, now),
  ]);
  return ins.meta.changes === 1;
}

const wipe = (db, id, status, cond = "1 = 1") => [
  db
    .prepare(
      `UPDATE items SET title = NULL, body = NULL, comment = NULL
       WHERE doc_id = ? AND EXISTS (SELECT 1 FROM docs WHERE docs.doc_id = items.doc_id AND ${cond})`,
    )
    .bind(id),
  db
    .prepare(
      `UPDATE docs SET status = '${status}', title = NULL, intro = NULL, has_content = 0,
         salt = NULL, digest = NULL, token_digest = NULL, token_expires = NULL
       WHERE doc_id = ? AND ${cond}`,
    )
    .bind(id),
];

const admin = {
  async publish(db, b) {
    const okText = (s, n) => typeof s === "string" && s.length <= n;
    const items = b.items;
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(b.doc_id) || !okText(b.title, 500) || !okText(b.intro, 100000)) return reply(400, { error: "bad_request" });
    if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) return reply(400, { error: "bad_item_count" });
    if (!items.every((it, i) => it?.seq === i + 1 && okText(it.title, 500) && okText(it.body, 100000))) return reply(400, { error: "bad_items" });
    if (await db.prepare("SELECT 1 FROM docs WHERE doc_id = ?").bind(b.doc_id).first()) return reply(409, { error: "exists" });
    await db.batch([
      db
        .prepare("INSERT INTO docs (doc_id, status, title, intro, item_count, created_at) VALUES (?, 'published', ?, ?, ?, ?)")
        .bind(b.doc_id, b.title, b.intro, items.length, Date.now()),
      ...items.map((it) => db.prepare("INSERT INTO items (doc_id, seq, title, body) VALUES (?, ?, ?, ?)").bind(b.doc_id, it.seq, it.title, it.body)),
    ]);
    return reply(200, { ok: true });
  },

  async issue(db, b) {
    if (typeof b.salt !== "string" || b.salt.length !== 32 || !HEX.test(b.salt)) return reply(400, { error: "bad_request" });
    if (typeof b.digest !== "string" || b.digest.length !== 64 || !HEX.test(b.digest)) return reply(400, { error: "bad_request" });
    const until = Date.now() + CODE_TTL_MS;
    const r = await db
      .prepare(
        `UPDATE docs SET status = 'issued', salt = ?, digest = ?, fails = 0, expires_at = ?, token_digest = NULL, token_expires = NULL
         WHERE doc_id = ? AND has_content = 1 AND status IN ('published','issued','opened','locked','expired')`,
      )
      .bind(b.salt, b.digest, until, b.doc_id)
      .run();
    return r.meta.changes === 1 ? reply(200, { ok: true, expires_at: until }) : reply(409, { error: "not_issuable" });
  },

  async status(db, b) {
    const d = await db.prepare("SELECT * FROM docs WHERE doc_id = ?").bind(b.doc_id).first();
    if (!d) return reply(404, { error: "not_found" });
    const left = await db
      .prepare("SELECT COUNT(comment) AS c, COUNT(title) + COUNT(body) AS t FROM items WHERE doc_id = ?")
      .bind(b.doc_id)
      .first();
    return reply(200, {
      status: isExpired(d, Date.now()) ? "expired" : d.status,
      has_content: d.has_content === 1 || d.title !== null || d.intro !== null || left.t > 0,
      has_code: d.salt !== null || d.digest !== null,
      has_session: d.token_digest !== null,
      has_comment: left.c > 0,
      item_count: d.item_count,
      fails: d.fails,
      expires_at: d.expires_at,
      opened_at: d.opened_at,
      decided_at: d.decided_at,
      fetched_at: d.fetched_at,
    });
  },

  async fetch(db, b) {
    const d = await db.prepare("SELECT * FROM docs WHERE doc_id = ?").bind(b.doc_id).first();
    if (!d) return reply(404, { error: "not_found" });
    const now = Date.now();
    if (isExpired(d, now) || (d.status === "expired" && d.has_content)) {
      const cond = `((status IN ('issued','locked') AND expires_at <= ${now}) OR (status = 'opened' AND expires_at <= ${now} AND token_expires <= ${now}) OR status = 'expired')`;
      await db.batch(wipe(db, b.doc_id, "expired", cond));
      return reply(200, { status: "expired" });
    }
    if (d.status !== "decided" && d.status !== "fetched") return reply(200, { status: d.status });
    const { results } = await db.prepare("SELECT seq, verdict, comment FROM items WHERE doc_id = ? ORDER BY seq").bind(b.doc_id).all();
    return reply(200, { status: d.status, decided_at: d.decided_at, items: results });
  },

  async ack(db, b) {
    const live = "EXISTS (SELECT 1 FROM docs WHERE docs.doc_id = items.doc_id AND status = 'decided')";
    await db.batch([
      db.prepare(`UPDATE items SET comment = NULL WHERE doc_id = ? AND ${live}`).bind(b.doc_id),
      db.prepare("UPDATE docs SET status = 'fetched', fetched_at = ? WHERE doc_id = ? AND status = 'decided'").bind(Date.now(), b.doc_id),
    ]);
    const d = await db.prepare("SELECT status FROM docs WHERE doc_id = ?").bind(b.doc_id).first();
    return d?.status === "fetched" ? reply(200, { ok: true }) : reply(409, { error: "not_decided" });
  },

  async revoke(db, b) {
    // keep_decided：主公已提交、本机还没标“已取回”时不撤，免得裁决丢掉（放弃用）
    const keep = b.keep_decided === true;
    const r = await db.batch(wipe(db, b.doc_id, "revoked", keep ? "status <> 'decided'" : undefined));
    if (r[1].meta.changes === 1) return reply(200, { ok: true });
    const d = keep && (await db.prepare("SELECT 1 FROM docs WHERE doc_id = ?").bind(b.doc_id).first());
    return d ? reply(409, { error: "decided" }) : reply(404, { error: "not_found" });
  },
};

async function api(request, env, path) {
  const isOpen = path === "/api/open";
  if (request.method !== "POST") return isOpen ? deny() : reply(405, { error: "method" });
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY) return isOpen ? deny() : reply(413, { error: "too_large" });
  const text = await request.text();
  if (text.length > MAX_BODY) return isOpen ? deny() : reply(413, { error: "too_large" });
  if (isOpen) return open(env.DB, parse(text));
  if (path === "/api/decide") return decide(env.DB, parse(text));
  const name = path.startsWith("/api/admin/") ? path.slice("/api/admin/".length) : "";
  if (!Object.hasOwn(admin, name)) return reply(404, { error: "not_found" });
  if (!(await verified(request, env, path, text))) return reply(401, { error: "unauthorized" });
  const body = parse(text);
  if (!body || typeof body.doc_id !== "string") return reply(400, { error: "bad_request" });
  return admin[name](env.DB, body);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const off = env.SITE_DISABLED !== "0"; // 不是明确的 "0" 就当停用
    if (path.startsWith("/api/")) {
      if (off) return reply(410, { error: "已停用" });
      try {
        return await api(request, env, path);
      } catch {
        // 不记录、不回显细节（异常信息里可能带请求内容）
        return path === "/api/open" ? deny() : reply(500, { error: "server_error" });
      }
    }
    if (off) return reply(410, DISABLED_HTML, "text/html; charset=utf-8");
    if (path === "/app.js") return reply(200, APP_JS, "text/javascript; charset=utf-8");
    if (path === "/app.css") return reply(200, CSS, "text/css; charset=utf-8");
    if (path === "/") return reply(200, INDEX_HTML, "text/html; charset=utf-8");
    return reply(404, "页面不存在", "text/plain; charset=utf-8");
  },
};
