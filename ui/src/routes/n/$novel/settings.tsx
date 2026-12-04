// `/n/$novel/settings`: providers, models, budget and chapters at once (DESIGN
// section 9, "Settings"). Saving goes through the config's own check inside a
// task, so a bad value comes back with the config's sentence and a save during
// a run is refused. Keys are never shown or asked for: only whether each
// provider is ready, and what to type in the terminal when it is not.

import { createFileRoute, getRouteApi, useRouter } from "@tanstack/react-router";
import { type FormEvent, Fragment, type ReactNode, useState } from "react";
import { getSettings } from "../../../api/novel.ts";
import { saveSettings } from "../../../api/tasks.ts";
import { Badge } from "../../../components/badge.tsx";
import { Button } from "../../../components/button.tsx";
import { Card } from "../../../components/card.tsx";
import { Field, INPUT_CLASS } from "../../../components/field.tsx";
import { useNovelEvents } from "../../../components/novel-events.tsx";
import { useInBrowser } from "../../../components/use-in-browser.ts";
import { parseBudget, problemText, usd } from "../../../shared/words.ts";
import {
	BLOCK_TEXT,
	BUDGET_FIELD_HINT,
	BUDGET_MISSING,
	busyText,
	CONCURRENCY_ERROR,
	CONCURRENCY_HINT,
	type EngineUse,
	KEYS_NOTE,
	MODEL_BLOCKS,
	type ModelBlock,
	NO_BACKUP,
	NO_CAP,
	NO_SPEND,
	PROVIDER_NAMES,
	PURPOSE_NAMES,
	providerText,
	SAVED,
	serverText,
	spentText,
} from "../../../shared/words-settings.ts";

const layout = getRouteApi("/n/$novel");

/** The settings page. Its loader is the config, engine readiness, priced models and spend. */
export const Route = createFileRoute("/n/$novel/settings")({
	loader: ({ params }) => getSettings({ data: { novel: params.novel } }),
	component: SettingsPage,
});

type SettingsData = Awaited<ReturnType<typeof getSettings>>;
type SettingsInput = Parameters<typeof saveSettings>[0]["data"]["settings"];
type Choice = SettingsInput["translate"];

const EFFORTS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly Choice["effort"][];
const THINKING = ["adaptive", "off"] as const satisfies readonly Choice["thinking"][];
const THINKING_NAMES: Record<Choice["thinking"], string> = { adaptive: "Adaptive", off: "Off" };

// The engine that runs `model`. The price table on the server names each
// model's provider; in the browser the model family says the same. The
// config's own check still refuses a pair that does not match.
const engineFor = (model: string): Choice["engine"] =>
	model.startsWith("gpt-") ? "openai-api" : "claude-api";

// The menus hold the priced models; a model in the config that is not priced (an old file) stays listed.
const modelOptions = (models: string[], current: string | undefined) =>
	current === undefined || models.includes(current) ? models : [current, ...models];

function SettingsPage() {
	const [result, setResult] = useState<SaveResult>(null);
	const data = Route.useLoaderData();
	const { fakeEngine } = layout.useLoaderData();
	const { config } = data;
	// The form starts again from the saved file whenever the saved values change.
	const key = JSON.stringify([
		config.translate,
		config.cheap,
		config.fallback,
		config.budgetUsd,
		config.concurrency,
	]);
	const use = (engine: string): EngineUse => ({
		translate: config.translate.engine === engine,
		cheap: config.cheap.engine === engine,
		fallback: config.fallback?.engine === engine,
	});

	return (
		<div className="space-y-6">
			<Card title="Providers">
				<ul className="divide-y divide-rule">
					{data.engines.flatMap((engine) => {
						const name = PROVIDER_NAMES[engine.id];
						if (name === undefined) return [];
						const text = providerText(engine, use(engine.id));
						return [
							<li
								key={engine.id}
								aria-label={name}
								className="grid items-start gap-x-6 gap-y-1 py-3 first:pt-0 last:pb-0 sm:grid-cols-[9rem_minmax(0,1fr)]"
							>
								<div className="flex items-center gap-2">
									<span className="font-medium text-ink">{name}</span>
									<Badge tone={engine.available ? "good" : "warn"}>{text.state}</Badge>
								</div>
								{text.detail && (
									<p className="max-w-prose text-ink-soft text-sm leading-relaxed">
										<Code text={text.detail} />
									</p>
								)}
							</li>,
						];
					})}
				</ul>
				<p className="mt-4 max-w-prose text-muted text-sm">{KEYS_NOTE}</p>
			</Card>

			<SettingsForm key={key} data={data} result={result} setResult={setResult} />

			<Card title="Spend so far" aside={<SpendTotal spend={data.spend} />}>
				{data.spend.byPurpose.length === 0 ? (
					<p className="text-muted text-sm">{NO_SPEND}</p>
				) : (
					<dl className="max-w-md divide-y divide-rule text-sm">
						{data.spend.byPurpose.map((row) => (
							<div key={row.purpose} className="flex items-baseline justify-between gap-6 py-2">
								<dt className="text-ink-soft">{PURPOSE_NAMES[row.purpose]}</dt>
								<dd className="tabular text-ink">{usd(row.costUsd, row.hasEstimate)}</dd>
							</div>
						))}
					</dl>
				)}
			</Card>

			<p className="px-1 text-muted text-xs">
				{serverText({ bun: data.bun, pricesAsOf: data.pricesAsOf, fake: fakeEngine })}
			</p>
		</div>
	);
}

function SpendTotal({ spend }: { spend: SettingsData["spend"] }) {
	const estimate = spend.byPurpose.some((row) => row.hasEstimate);
	return (
		<span className="tabular text-ink-soft text-sm">{spentText(spend.totalUsd, estimate)}</span>
	);
}

// Text with `code` spans, for sentences that name a terminal command or a variable.
function Code({ text }: { text: string }) {
	return text.split("`").map((part, i) =>
		i % 2 === 1 ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed sentence
			<code key={i} className="rounded bg-sunk px-1 py-0.5 text-[0.85em] text-ink">
				{part}
			</code>
		) : (
			// biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed sentence
			<Fragment key={i}>{part}</Fragment>
		),
	);
}

// What one row of the models table holds while it is edited. The backup row
// keeps its choice while "No backup" is picked, so picking a model again restores it.
type Row = { choice: Choice; off: boolean };

// A starting choice for a backup that the config does not have: the other provider's first model.
function backupFor(translate: Choice, models: string[]): Choice {
	const model = models.find((m) => engineFor(m) !== translate.engine) ?? translate.model;
	return { engine: engineFor(model), model, effort: "medium", thinking: "adaptive" };
}

// How the last save went. Kept by the page, because a save remounts the form.
type SaveResult = { ok: boolean; text: string } | null;

function SettingsForm({
	data,
	result,
	setResult,
}: {
	data: SettingsData;
	result: SaveResult;
	setResult: (result: SaveResult) => void;
}) {
	const { novel } = Route.useParams();
	const router = useRouter();
	const { activity } = useNovelEvents();
	const { config, models } = data;

	const [rows, setRows] = useState<Record<ModelBlock, Row>>({
		translate: { choice: config.translate, off: false },
		cheap: { choice: config.cheap, off: false },
		fallback: {
			choice: config.fallback ?? backupFor(config.translate, models),
			off: config.fallback === null,
		},
	});
	const [budget, setBudget] = useState(config.budgetUsd === null ? "" : String(config.budgetUsd));
	const [noCap, setNoCap] = useState(config.budgetUsd === null);
	const [concurrency, setConcurrency] = useState(String(config.concurrency));
	const [errors, setErrors] = useState<{ budget?: string; concurrency?: string }>({});
	const [saving, setSaving] = useState(false);
	// Before the page is live a click on Save would submit the bare HTML form.
	const live = useInBrowser();

	const busy = busyText(activity);
	const change = (block: ModelBlock, next: Partial<Choice> & { off?: boolean }) => {
		const { off, ...choice } = next;
		setRows((all) => ({
			...all,
			[block]: { choice: { ...all[block].choice, ...choice }, off: off ?? all[block].off },
		}));
		setResult(null);
	};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const nextErrors: typeof errors = {};
		let budgetUsd: number | null = null;
		if (!noCap) {
			const parsed = parseBudget(budget);
			if ("error" in parsed) nextErrors.budget = parsed.error;
			else if (parsed.budgetUsd === null) nextErrors.budget = BUDGET_MISSING;
			else budgetUsd = parsed.budgetUsd;
		}
		const chapters = Number(concurrency.trim());
		if (!Number.isInteger(chapters) || chapters < 1 || chapters > 64) {
			nextErrors.concurrency = CONCURRENCY_ERROR;
		}
		setErrors(nextErrors);
		if (nextErrors.budget || nextErrors.concurrency) return;

		const settings: SettingsInput = {
			translate: rows.translate.choice,
			cheap: rows.cheap.choice,
			fallback: rows.fallback.off ? null : rows.fallback.choice,
			budgetUsd,
			concurrency: chapters,
		};
		setSaving(true);
		setResult(null);
		try {
			await saveSettings({ data: { novel, settings } });
			setResult({ ok: true, text: SAVED });
			await router.invalidate();
		} catch (error) {
			setResult({ ok: false, text: problemText(error) });
		} finally {
			setSaving(false);
		}
	};

	return (
		<Card title="Models, budget and speed">
			<form onSubmit={(event) => void submit(event)} className="space-y-6">
				<div className="overflow-x-auto">
					<table className="w-full min-w-[40rem] border-collapse text-sm">
						<thead>
							<tr className="text-left text-muted text-xs">
								<th scope="col" className="pb-2 pr-4 font-medium">
									Used for
								</th>
								<th scope="col" className="pb-2 pr-3 font-medium">
									Model
								</th>
								<th scope="col" className="pb-2 pr-3 font-medium">
									Effort
								</th>
								<th scope="col" className="pb-2 font-medium">
									Thinking
								</th>
							</tr>
						</thead>
						<tbody>
							{MODEL_BLOCKS.map((block) => (
								<ModelRow
									key={block}
									block={block}
									row={rows[block]}
									models={models}
									onChange={(next) => change(block, next)}
								/>
							))}
						</tbody>
					</table>
				</div>

				<div className="grid gap-6 border-rule border-t pt-5 sm:grid-cols-2">
					<Field label="Budget" hint={BUDGET_FIELD_HINT} error={errors.budget ?? null}>
						{(props) => (
							<div className="flex flex-wrap items-center gap-3">
								<span className="inline-flex items-center gap-1 text-ink-soft">
									$
									<input
										{...props}
										inputMode="decimal"
										value={noCap ? "" : budget}
										disabled={noCap}
										placeholder={noCap ? NO_CAP : "60.00"}
										onChange={(event) => {
											setBudget(event.target.value);
											setResult(null);
										}}
										className={`${INPUT_CLASS} tabular w-32 disabled:opacity-50`}
									/>
								</span>
								<label className="inline-flex items-center gap-2 text-ink text-sm">
									<input
										type="checkbox"
										checked={noCap}
										onChange={(event) => {
											setNoCap(event.target.checked);
											setResult(null);
										}}
										className="size-4 accent-indigo"
									/>
									{NO_CAP}
								</label>
							</div>
						)}
					</Field>
					<Field
						label="Chapters at once"
						hint={CONCURRENCY_HINT}
						error={errors.concurrency ?? null}
					>
						{(props) => (
							<input
								{...props}
								type="number"
								min={1}
								max={64}
								step={1}
								value={concurrency}
								onChange={(event) => {
									setConcurrency(event.target.value);
									setResult(null);
								}}
								className={`${INPUT_CLASS} tabular w-24`}
							/>
						)}
					</Field>
				</div>

				<div className="flex flex-wrap items-center gap-4 border-rule border-t pt-5">
					<Button type="submit" variant="primary" disabled={!live || saving || busy !== null}>
						{saving ? "Saving…" : "Save settings"}
					</Button>
					<p role="status" className="max-w-prose text-sm">
						{busy !== null ? (
							<span className="text-ochre">{busy}</span>
						) : result ? (
							<span className={result.ok ? "text-moss" : "text-brick"}>{result.text}</span>
						) : null}
					</p>
				</div>
			</form>
		</Card>
	);
}

const SELECT_CLASS = `${INPUT_CLASS} py-1 pr-8 disabled:opacity-50`;

function ModelRow({
	block,
	row,
	models,
	onChange,
}: {
	block: ModelBlock;
	row: Row;
	models: string[];
	onChange: (next: Partial<Choice> & { off?: boolean }) => void;
}) {
	const { name, hint } = BLOCK_TEXT[block];
	const { choice, off } = row;
	const label = (what: string) => `${name}: ${what}`;
	return (
		<tr className="border-rule border-t align-top">
			<th scope="row" className="py-3 pr-4 text-left font-normal">
				<span className="block font-medium text-ink">{name}</span>
				<span className="block max-w-56 text-muted text-xs leading-snug">{hint}</span>
			</th>
			<Cell>
				<select
					aria-label={label("model")}
					value={off ? "" : choice.model}
					onChange={(event) => {
						const model = event.target.value;
						if (model === "") onChange({ off: true });
						else onChange({ model, engine: engineFor(model), off: false });
					}}
					className={`${SELECT_CLASS} w-full max-w-60`}
				>
					{block === "fallback" && <option value="">{NO_BACKUP}</option>}
					{modelOptions(models, choice.model).map((model) => (
						<option key={model} value={model}>
							{model}
						</option>
					))}
				</select>
				{!off && <span className="mt-1 block text-muted text-xs">on {choice.engine}</span>}
			</Cell>
			<Cell>
				<select
					aria-label={label("effort")}
					value={choice.effort}
					disabled={off}
					onChange={(event) => {
						const effort = EFFORTS.find((e) => e === event.target.value);
						if (effort) onChange({ effort });
					}}
					className={SELECT_CLASS}
				>
					{EFFORTS.map((effort) => (
						<option key={effort} value={effort}>
							{effort}
						</option>
					))}
				</select>
			</Cell>
			<Cell>
				<select
					aria-label={label("thinking")}
					value={choice.thinking}
					disabled={off}
					onChange={(event) => {
						const thinking = THINKING.find((t) => t === event.target.value);
						if (thinking) onChange({ thinking });
					}}
					className={SELECT_CLASS}
				>
					{THINKING.map((thinking) => (
						<option key={thinking} value={thinking}>
							{THINKING_NAMES[thinking]}
						</option>
					))}
				</select>
			</Cell>
		</tr>
	);
}

function Cell({ children }: { children: ReactNode }) {
	return <td className="py-3 pr-3">{children}</td>;
}
