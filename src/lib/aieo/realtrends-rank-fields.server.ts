import { parse, type HTMLElement } from "node-html-parser";

/**
 * RealTrends sometimes streams a rank after its card. React identifies the
 * destination with a literal $RS(sourceId, placeholderId) instruction. Read
 * that association as data so unrelated numbers on the page stay unrelated.
 */
export function restoreRealTrendsRankFields(html: string): string {
  if (!html.includes("P:")) return html;
  const root = parse(html);
  const uniqueIds = new Map<string, HTMLElement | null>();
  for (const element of root.querySelectorAll('[id^="P:"], [id^="S:"]')) {
    uniqueIds.set(element.id, uniqueIds.has(element.id) ? null : element);
  }
  const transfers = new Map<string, string | null>();
  const usedSources = new Set<string>();
  const repeatedSources = new Set<string>();
  for (const script of root.querySelectorAll("script:not([src])")) {
    const type = script.getAttribute("type");
    if (type && !/^(?:text|application)\/javascript$/i.test(type)) continue;
    const body = script.rawText.trim();
    if (!body.startsWith("$RS(") && !body.startsWith("$RS=function(")) continue;
    const calls = body.matchAll(/(?:^|;)\s*\$RS\(\s*"(S:[\da-f]+)"\s*,\s*"(P:[\da-f]+)"\s*\)\s*(?=;|$)/gi);
    for (const [, source, target] of calls) {
      transfers.set(target, transfers.has(target) ? null : source);
      if (usedSources.has(source)) repeatedSources.add(source);
      usedSources.add(source);
    }
  }

  for (const slot of root.querySelectorAll('template[id^="P:"]')) {
    const label = slot.previousElementSibling?.textContent.trim();
    if (label !== "Sides Rank" && label !== "Volume Rank") continue;
    const target = slot.id;
    const source = transfers.get(target);
    let rank = "unavailable";
    if (source && !repeatedSources.has(source) && uniqueIds.get(target) === slot) {
      const fragment = uniqueIds.get(source);
      const cell = fragment?.firstElementChild;
      if (fragment?.tagName === "DIV" && fragment.hasAttribute("hidden") && cell &&
          fragment.childElementCount === 1 && /^(div|span)$/i.test(cell.tagName) &&
          !cell.hasAttribute("hidden") && cell.childElementCount === 0) {
        const value = cell.textContent.trim();
        if (/^(?:[1-9]\d{0,8}|-)$/.test(value) && fragment.textContent.trim() === value) rank = value;
      }
    }
    slot.replaceWith(" " + rank + " ");
  }
  return root.toString();
}
