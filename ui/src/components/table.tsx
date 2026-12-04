// A plain data table: header row, hairline rows, numbers aligned right.

import type { ReactNode } from "react";

/** One column heading, unique in its table; `numeric` right-aligns it and its cells' numbers line up. */
export type Column = { label: string; numeric?: boolean };

/**
 * A table with the UI's look. Rows are `<tr>` children with `<td>` cells; a
 * cell with `data-numeric` is right-aligned in tabular figures.
 */
export function Table({
	columns,
	children,
	caption,
}: {
	columns: Column[];
	children: ReactNode;
	caption?: ReactNode;
}) {
	return (
		<div className="overflow-x-auto">
			<table className="w-full border-collapse text-sm [&_td[data-numeric]]:tabular [&_td[data-numeric]]:text-right [&_td]:border-rule [&_td]:border-t [&_td]:px-3 [&_td]:py-2 [&_tr:hover_td]:bg-sunk/60">
				{caption && <caption className="mb-2 text-left text-muted text-sm">{caption}</caption>}
				<thead>
					<tr>
						{columns.map((column) => (
							<th
								key={column.label}
								scope="col"
								className={`px-3 pb-2 font-medium text-muted text-xs ${column.numeric ? "text-right" : "text-left"}`}
							>
								{column.label}
							</th>
						))}
					</tr>
				</thead>
				<tbody>{children}</tbody>
			</table>
		</div>
	);
}
