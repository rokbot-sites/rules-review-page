// 页面静态壳：不含任何审核内容。内容和意见一律用 textContent 显示，不解析 HTML、Markdown。
export const DISABLED_HTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>已停用</title><p>已停用</p></html>`;

export const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>审核页</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<main>
<h1>审核页</h1>
<section id="gate">
<label>文档编号<input id="doc" autocomplete="off" spellcheck="false"></label>
<label>访问串<input id="code" type="password" autocomplete="off" spellcheck="false"></label>
<button id="go" type="button">打开</button>
</section>
<section id="review" hidden>
<p id="timer" role="status"></p>
<h2 id="title"></h2>
<div id="intro" class="text"></div>
<div id="items"></div>
<button id="send" type="button">提交</button>
</section>
<p id="msg" role="alert"></p>
</main>
<script src="/app.js"></script>
</body>
</html>`;

export const CSS = `body{margin:0;background:#f6f7f9;color:#1c2330;font:16px/1.7 system-ui,sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:22px}h2{font-size:20px}h3{font-size:17px;margin:0 0 8px}
section>label{display:block;margin:12px 0}
input:not([type=radio]),textarea{display:block;width:100%;box-sizing:border-box;padding:10px;font:inherit;border:1px solid #b6bfcc;border-radius:6px}
textarea{min-height:96px}
button{padding:10px 24px;font:inherit;color:#fff;background:#1f5fbf;border:0;border-radius:6px}
button:disabled{background:#8a95a5}
.text{white-space:pre-wrap;overflow-wrap:anywhere}
.item{background:#fff;border:1px solid #d8dee8;border-radius:8px;padding:16px;margin:16px 0}
.item.bad{border-color:#c0392b}
.pick label{display:inline-block;margin:12px 20px 0 0}
.hint{color:#5b6678;font-size:14px;margin:4px 0}
#timer{position:sticky;top:0;background:#f6f7f9;padding:8px 0;margin:0}
#timer.warn{background:#c0392b;color:#fff;font-weight:700;padding:12px;border-radius:6px}
#msg{color:#b03024;font-weight:600}
[hidden]{display:none!important}`;

export const APP_JS = `"use strict";
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var DENY = "无法打开，请联系萧何";
  var MAYBE = "可能已经提交过，请联系萧何确认";
  var WARN_SECONDS = 300;
  var token = null, rows = [], maxComment = 500, clock = null, sending = false;
  var unsure = false; // 本次会话里有过一次提交没等到明确结果

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function say(t) { $("msg").textContent = t; }
  function post(path, body) {
    return fetch(path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer"
    });
  }
  function finish(text) {
    token = null; rows = [];
    if (clock) clearInterval(clock);
    ["title", "intro", "items"].forEach(function (id) { $(id).textContent = ""; });
    $("review").hidden = true;
    say(text);
  }

  // 会话还在时，关页或刷新前由浏览器弹确认
  window.addEventListener("beforeunload", function (e) {
    if (token) { e.preventDefault(); e.returnValue = ""; }
  });

  function addItem(it) {
    var box = el("div", "item");
    box.appendChild(el("h3", "", it.seq + ". " + it.title));
    box.appendChild(el("div", "text", it.body));
    var pick = el("div", "pick"), row = { seq: it.seq, verdict: "", box: box };
    var area = el("textarea"), wrap = el("div"), count = el("p", "hint");
    wrap.hidden = true;
    [["pass", "通过"], ["reject", "驳回"], ["revise", "改后通过"]].forEach(function (v) {
      var lab = el("label"), r = el("input");
      r.type = "radio"; r.name = "v" + it.seq; r.value = v[0];
      r.addEventListener("change", function () {
        row.verdict = v[0]; wrap.hidden = v[0] !== "revise"; box.classList.remove("bad");
      });
      lab.appendChild(r); lab.appendChild(document.createTextNode(" " + v[1]));
      pick.appendChild(lab);
    });
    area.setAttribute("aria-label", "第 " + it.seq + " 项修改意见");
    function recount() { count.textContent = Array.from(area.value).length + " / " + maxComment + " 字"; }
    area.addEventListener("input", recount); recount();
    wrap.appendChild(el("p", "hint", "写清要改什么（必填）。请勿填写密钥、密码等敏感信息"));
    wrap.appendChild(area); wrap.appendChild(count);
    box.appendChild(pick); box.appendChild(wrap);
    row.area = area; rows.push(row);
    $("items").appendChild(box);
  }

  function problems(p) {
    var out = [];
    function add(list, tail) { if (list && list.length) out.push("第 " + list.join("、") + " 项" + tail); }
    add(p.missing, "未选"); add(p.no_comment, "缺修改意见");
    add(p.too_long, "修改意见超过 " + maxComment + " 字"); add(p.invalid, "填写不合规");
    rows.forEach(function (r) {
      var bad = ["missing", "no_comment", "too_long", "invalid"].some(function (k) { return (p[k] || []).indexOf(r.seq) >= 0; });
      r.box.classList.toggle("bad", bad);
    });
    return out.join("；");
  }

  $("go").addEventListener("click", async function () {
    var body = { doc_id: $("doc").value.trim(), code: $("code").value.trim() };
    $("code").value = ""; say(""); $("go").disabled = true;
    try {
      var r = await post("/api/open", body);
      if (!r.ok) { say(r.status === 410 ? "已停用" : DENY); return; }
      var d = await r.json();
      token = d.token; maxComment = d.max_comment; rows = []; unsure = false;
      $("gate").hidden = true; $("review").hidden = false;
      $("title").textContent = d.title; $("intro").textContent = d.intro;
      d.items.forEach(addItem);
      var end = Date.now() + d.session_seconds * 1000;
      var tick = function () {
        var left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
        var warn = left <= WARN_SECONDS;
        $("timer").classList.toggle("warn", warn);
        $("timer").textContent = (warn ? "时间快到了，请尽快提交！" : "") + "剩余 " + Math.floor(left / 60) + " 分 " + (left % 60) + " 秒，期间不要刷新或关页面，否则填的内容会丢";
        if (!left) finish("已超时，请联系萧何重新取串");
      };
      clock = setInterval(tick, 1000); tick();
    } catch (e) { say("网络出错，请联系萧何"); }
    finally { body = null; $("go").disabled = false; }
  });

  $("send").addEventListener("click", async function () {
    if (!token || sending) return;
    var p = { missing: [], no_comment: [], too_long: [] };
    var items = rows.map(function (r) {
      var o = { seq: r.seq, verdict: r.verdict }, t = r.area.value;
      if (!r.verdict) p.missing.push(r.seq);
      if (r.verdict === "revise") {
        o.comment = t;
        if (!t.trim()) p.no_comment.push(r.seq);
        else if (Array.from(t).length > maxComment) p.too_long.push(r.seq);
      }
      return o;
    });
    var text = problems(p);
    if (text) { say(text); return; }
    sending = true; $("send").disabled = true; say("");
    try {
      var r = await post("/api/decide", { token: token, items: items });
      if (r.ok) finish("已记录。请回到对话和萧何逐项核对");
      else if (r.status === 422) say(problems(await r.json()));
      else if (r.status === 403 || r.status === 410) finish(r.status === 410 ? "已停用" : unsure ? MAYBE : DENY);
      else { unsure = true; say("提交没有成功，请再点一次提交；仍不行请联系萧何"); }
    } catch (e) { unsure = true; say("网络出错，请再点一次提交；仍不行请联系萧何"); }
    finally { sending = false; $("send").disabled = false; }
  });
})();
`;
