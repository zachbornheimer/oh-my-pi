import { expect, test } from "bun:test";
import { buildChart, planChart } from "../src/auto-graph/chart-plan";
import { renderChartSvg } from "../src/auto-graph/chart-svg";
import { analyzeTable } from "../src/auto-graph/table-data";

// DejaVu Sans, the fallback face on most Linux desktops, sets `contradicted → insufficient` 13.31em wide
// (advances read from DejaVuSans.ttf): 173px at the 13px label size.
const DEJAVU_LABEL_WIDTH = 13.31 * 13;

test("sizes the label column so a DejaVu-set label ends before the bars (#16623)", () => {
	const label = "contradicted → insufficient";
	const table = analyzeTable(
		["Reference change", "Count"],
		[
			["insufficient（删除后）", "14"],
			[label, "27"],
			["supported", "9"],
		],
	);
	const svg = renderChartSvg(buildChart(table, planChart(table)!)!);
	const labelX = Number(new RegExp(`<text x="([\\d.]+)"[^>]*>${label}</text>`).exec(svg)?.[1]);
	const barX = Number(/<rect x="([\d.]+)"[^>]*fill="var\(--c1\)"/.exec(svg)?.[1]);
	expect(barX).toBeGreaterThan(labelX + DEJAVU_LABEL_WIDTH);
});
