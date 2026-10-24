import type { SkillRecord } from "./index.js";

export interface SearchResult {
  skill_id: string;
  name: string;
  short_description: string;
  library: string;
  score: number;
  matched_by: string[];
  content_hash: string;
}

// 显式指定：$name 可出现在句中；/name 只取句首或空白后的命令式 token，
// 避免把 URL / 绝对路径 / 邮箱里的符号误判成显式技能名。
function extractExplicit(query: string): string | null {
  const dollar = query.match(/(?<![a-zA-Z0-9])\$([a-zA-Z][\w-]*)/);
  if (dollar) return dollar[1].toLowerCase();
  const slash = query.match(/(?:^|\s)\/([a-zA-Z][\w-]*)(?![\w/-])/);
  return slash ? slash[1].toLowerCase() : null;
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1);
}

// 中文没有空格分词，用连续汉字的 2-gram 做召回锚点（"演示文稿" → 演示/示文/文稿）。
function cjkBigrams(s: string): Set<string> {
  const out = new Set<string>();
  const segs = s.match(/[一-鿿]{2,}/g) || [];
  for (const seg of segs) {
    for (let i = 0; i + 1 < seg.length; i++) out.add(seg.slice(i, i + 2));
  }
  return out;
}

const PATH_TOKEN_STOP = new Set(["skill", "skills", "md"]);

// 显式名优先：完整名 > 目录名别名 > 前缀 > 词边界后缀；全部未命中返回空，不再退化到通用打分。
function resolveExplicit(
  index: SkillRecord[],
  explicit: string
): Array<{ s: SkillRecord; score: number; matched: string[] }> {
  const names = (s: SkillRecord) => [s.name.toLowerCase(), ...s.aliases];
  const tiers: Array<{ score: number; tag: string; match: (s: SkillRecord) => boolean }> = [
    { score: 100, tag: "explicit", match: (s) => s.name.toLowerCase() === explicit },
    { score: 95, tag: "explicit_alias", match: (s) => s.aliases.includes(explicit) },
    {
      score: 90,
      tag: "explicit_prefix",
      match: (s) => names(s).some((n) => n.startsWith(explicit)),
    },
    {
      score: 85,
      tag: "explicit_suffix",
      match: (s) => names(s).some((n) => n.endsWith(`-${explicit}`)),
    },
  ];
  for (const tier of tiers) {
    const hits = index.filter(tier.match);
    if (hits.length) return hits.map((s) => ({ s, score: tier.score, matched: [tier.tag] }));
  }
  return [];
}

function toResult(s: SkillRecord, score: number, matched: string[]): SearchResult {
  return {
    skill_id: s.skill_id,
    name: s.name,
    short_description: s.short_description,
    library: s.library_id,
    score: Math.min(1, score / 100),
    matched_by: matched,
    content_hash: s.content_hash,
  };
}

// 阶段 0 确定性规则匹配：显式名 > 完整名 > 关键词/触发词 > 中文 bigram > 描述/路径。
export function searchSkills(
  index: SkillRecord[],
  query: string,
  limit: number
): SearchResult[] {
  const q = query.toLowerCase();
  const explicit = extractExplicit(query);
  if (explicit) {
    const hits = resolveExplicit(index, explicit);
    if (hits.length === 0) return [];
    return hits.slice(0, limit).map(({ s, score, matched }) => toResult(s, score, matched));
  }
  const qTokens = new Set(tokenize(query));
  const qBigrams = cjkBigrams(query);

  const scored = index
    .map((s) => {
      const name = s.name.toLowerCase();
      let score = 0;
      const matched: string[] = [];

      // 完整技能名出现在查询里（子串，兼容中文无分词）
      if (name.length > 1 && q.includes(name)) {
        score += 40;
        if (!matched.includes("name")) matched.push("name");
      }
      // 关键词/触发词命中（双向子串：短词出现在查询里，或查询词出现在触发词里）
      let kwHit = 0;
      for (const kw of s.keywords) {
        const k = kw.toLowerCase();
        if (!k) continue;
        if (q.includes(k) || (k.length > 3 && k.includes(q))) kwHit++;
      }
      if (kwHit) {
        score += Math.min(40, kwHit * 15);
        matched.push("keyword");
      }
      // 中文 bigram 交集（覆盖 name + description + keywords/triggers）
      const hay = cjkBigrams(
        `${s.name} ${s.short_description} ${s.keywords.join(" ")}`
      );
      let bg = 0;
      for (const b of qBigrams) if (hay.has(b)) bg++;
      if (bg) {
        score += Math.min(45, bg * 7);
        matched.push("cjk");
      }
      // 描述 token 交集（英文）
      const descTokens = new Set(tokenize(s.short_description));
      let overlap = 0;
      for (const t of qTokens) if (descTokens.has(t)) overlap++;
      if (overlap) {
        score += Math.min(25, overlap * 8);
        matched.push("description");
      }
      // 路径片段
      const pathToks = tokenize(s.package_dir).filter((t) => !PATH_TOKEN_STOP.has(t));
      for (const t of qTokens) {
        if (pathToks.includes(t)) {
          score += 3;
          if (!matched.includes("path")) matched.push("path");
          break;
        }
      }

      return { s, score, matched };
    })
    .filter((x) => x.score > 0);

  // 稳定排序：分数 desc → 名称 → skill_id
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.s.name.localeCompare(b.s.name) ||
      a.s.skill_id.localeCompare(b.s.skill_id)
  );

  return scored.slice(0, limit).map((x) => toResult(x.s, x.score, x.matched));
}
