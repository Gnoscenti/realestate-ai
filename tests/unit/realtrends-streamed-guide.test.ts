import { describe, expect, it } from "vitest";
import { analyzeGuidePages, readRealTrendsRanking } from "@/lib/aieo/guide.server";
import { restoreRealTrendsRankFields } from "@/lib/aieo/realtrends-rank-fields.server";
import { visiblePageText } from "@/lib/aieo/visibility/expertise.server";

const input = {
  entityKind: "agent" as const,
  name: "Julie Pierce Casey",
  area: "Rancho Santa Fe, CA",
  website: "https://juliepiercecasey.com/about",
  rankingUrl: "https://www.realtrends.com/agent-profile/julie-pierce-casey-california/",
  brokerage: "", brokerUrl: "", additionalUrl: "",
};
const slot = '<template id="P:a2"></template>';
const fragment = '<div hidden id="S:b4"><div>1</div></div>';
const transfer = '<script>$RS=function(a,b){return a+b};$RS("S:b4","P:a2")</script>';

function ranking(cell: string, tail: string) {
  const html = '<h2>About Julie Pierce Casey</h2><p>Julie Pierce Casey is a nationally ranked agent.</p>' +
    '<div>Location</div><div>Rancho Santa Fe, CA</div><div>Country</div><div>United States</div>' +
    '<h2>RealTrends Verified Performance</h2><div>Based On 2025 Sales Data</div>' +
    '<div>Sides</div><div>20</div><div>Volume</div><div>$33.61M</div>' +
    '<div>National Volume Rank 2901 Sides Rank -</div><div>State Volume Rank 853 Sides Rank -</div>' +
    '<h3>City</h3><div>Volume Rank</div><div>5</div><div><div>Sides Rank</div>' + cell + '</div>' +
    '<aside>Market Update for November 30, 2026. 17 homes.</aside>' + tail + '<h3>Awards</h3>';
  const text = visiblePageText(restoreRealTrendsRankFields(html));
  return analyzeGuidePages(input, [{ role: "ranking", url: input.rankingUrl, text }], "2026-11-30").ranking;
}

describe("RealTrends guide rank cells", () => {
  it("reads the numeric fragment assigned to the city's field, even when a widget intervenes", () => {
    const unrelated = '<div hidden id="S:9"><div>99</div></div><script>$RS("S:9","P:8")</script>';
    expect(ranking(slot, unrelated + fragment + transfer)).toMatchObject({
      city: "Rancho Santa Fe", citySidesRank: 1, sides: 20, year: 2025, volumeMillions: 33.61,
    });
  });
  it("does not truncate a multi-digit rank at the scan limit", () => {
    const header = "Location Rancho Santa Fe, CA Country United States About Julie Pierce Casey is a nationally ranked agent. RealTrends Verified Performance Based On 2025 Sales Data Sides 20 Volume $33.61M";
    const card = " City Volume Rank 5 Sides Rank ";
    const padding = " ".repeat(499 - card.length);
    expect(readRealTrendsRanking(input, input.rankingUrl, header + padding + card + "12 Awards")).toBeNull();
    expect(readRealTrendsRanking(input, input.rankingUrl, header + padding.slice(1) + card + "12 Awards")?.citySidesRank).toBe(12);
  });
  it("preserves inline rank cells", () => {
    expect(ranking("<span>12</span>", "")?.citySidesRank).toBe(12);
  });
  it.each([
    ["missing transfer", fragment],
    ["transfer points to a different slot", fragment + '<script>$RS("S:b4","P:a3")</script>'],
    ["conflicting assignments", fragment + transfer + '<script>$RS("S:9","P:a2")</script>'],
    ["duplicate source id", fragment + fragment + transfer],
    ["source assigned twice", fragment + transfer + '<script>$RS("S:b4","P:8")</script>'],
    ["widget in the fragment", '<div hidden id="S:b4"><div>November 30, 2026</div></div>' + transfer],
    ["duplicate destination id", fragment + transfer + slot],
    ["transfer inside inert data", fragment + '<script type="text/plain">$RS("S:b4","P:a2")</script>'],
  ])("leaves the rank unknown for %s", (_label, tail) => {
    expect(ranking(slot, tail)).toBeNull();
  });
});
