// Minimal, dependency-free RSS 2.0 / Atom parser (enough for FxEmbed and RSSHub output).

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeEntities(s) {
  return (s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

const unCdata = (s) => (s || "").replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1");

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? unCdata(m[1]) : null;
}
function attrs(block, name) {
  const out = [];
  for (const m of block.matchAll(new RegExp(`<${name}\\s([^>]*?)/?>`, "gi"))) {
    const a = {};
    for (const p of m[1].matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) a[p[1]] = decodeEntities(p[2]);
    out.push(a);
  }
  return out;
}

/** HTML -> plain text, keeping line breaks. */
export function htmlToText(html) {
  return decodeEntities(
    (html || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
      .replace(/<(?:script|style)[\s\S]*?<\/(?:script|style)>/gi, "")
      .replace(/<[^>]+>/g, ""),
  ).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function parseFeed(xml) {
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const head = xml.split(/<(?:item|entry)[\s>]/i)[0];
  const channel = {
    title: htmlToText(tag(head, "title") || ""),
    image: (head.match(/<image>[\s\S]*?<url>([\s\S]*?)<\/url>/i) || [])[1] || tag(head, "icon") || tag(head, "logo") || null,
    link: isAtom ? attrs(head, "link").find((l) => !l.rel || l.rel === "alternate")?.href : tag(head, "link"),
  };
  const items = [];
  const re = isAtom ? /<entry[\s>][\s\S]*?<\/entry>/gi : /<item[\s>][\s\S]*?<\/item>/gi;
  for (const m of xml.matchAll(re)) {
    const b = m[0];
    const link = isAtom ? (attrs(b, "link").find((l) => !l.rel || l.rel === "alternate")?.href || "") : decodeEntities(tag(b, "link") || "").trim();
    const html = tag(b, isAtom ? "content" : "description") || tag(b, "summary") || "";
    const date = tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date");
    const media = [];
    for (const e of [...attrs(b, "enclosure"), ...attrs(b, "media:content")]) {
      const url = e.url;
      if (!url) continue;
      const type = /video|mp4/i.test(e.type || e.medium || url) ? "video" : "image";
      media.push({ type, url });
    }
    const thumbs = attrs(b, "media:thumbnail").map((t) => t.url).filter(Boolean);
    media.filter((m) => m.type === "video").forEach((m, i) => { m.preview = thumbs[i] || thumbs[0] || null; });
    for (const im of html.matchAll(/<img[^>]+src="([^"]+)"/gi)) {
      const url = decodeEntities(im[1]);
      if (!media.some((x) => x.url === url || x.preview === url)) media.push({ type: "image", url });
    }
    items.push({
      id: decodeEntities(tag(b, isAtom ? "id" : "guid") || link),
      link,
      title: htmlToText(tag(b, "title") || ""),
      text: htmlToText(html),
      date: date ? Date.parse(date.trim()) : NaN,
      author: htmlToText(tag(b, "author") || tag(b, "dc:creator") || ""),
      media,
    });
  }
  return { channel, items };
}
