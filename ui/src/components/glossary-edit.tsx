// The glossary page's edit dialog (P16): change one term, add a new one, or
// delete one the owner set. Every save goes through the glossary server
// functions, which run as a locked task and always save the term as `manual`.

import { useRouter } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useState } from "react";
import type { GlossaryEntry } from "../../../src/core/types.ts";
import { deleteGlossaryEntry, saveGlossaryEntry } from "../api/tasks.ts";
import { problemText } from "../shared/words.ts";
import { KIND_NAMES, STATUS_NAMES } from "../shared/words-glossary.ts";
import {
	ADD_LABEL,
	deleteConfirmText,
	deletedText,
	EDIT_INTRO,
	FIELD_HINTS,
	GENDER_NAMES,
	GLOSSARY_REFUSALS,
	LEARNED_ENTRY_NOTE,
	MORE_LABEL,
	STATUS_CHOICES,
	savedText,
} from "../shared/words-glossary-edit.ts";
import { Button } from "./button.tsx";
import { Dialog } from "./dialog.tsx";
import { Field, INPUT_CLASS } from "./field.tsx";

type Edit = Parameters<typeof saveGlossaryEntry>[0]["data"]["entry"];

// The form's own state: lists are edited as one line per item.
type Draft = Omit<Edit, "aliases" | "acceptedRenderings" | "note" | "adding" | "version"> & {
	aliases: string;
	acceptedRenderings: string;
	note: string;
};

const EMPTY: Draft = {
	source: "",
	rendering: "",
	type: "character",
	gender: "unknown",
	status: "locked",
	aliases: "",
	acceptedRenderings: "",
	note: "",
	allowShort: false,
};

const draftOf = (entry: GlossaryEntry): Draft => ({
	source: entry.source,
	rendering: entry.rendering,
	type: entry.type,
	gender: entry.gender,
	status: entry.status,
	aliases: entry.aliases.join("\n"),
	acceptedRenderings: entry.acceptedRenderings.join("\n"),
	note: entry.note ?? "",
	allowShort: entry.allowShort,
});

const linesOf = (text: string) => text.split("\n").filter((line) => line.trim() !== "");

// True when `value` is one of `names`' keys.
const keyOf = <K extends string>(names: Record<K, string>, value: string): value is K =>
	Object.hasOwn(names, value);

/**
 * The edit dialog for `entry`, or for a new term when `entry` is null.
 * `entry` is the released entry as the page's data has it now, with its
 * `version`. The page unmounts the dialog, draft and all, once its source
 * leaves the released list (U39), and keys it by source and version, so a
 * rebuilt entry gets a fresh draft; `changed` then says the entry is not the
 * one the owner opened. Save sends the version, and the server refuses it
 * when the entry has moved on (U56). `busy` is why nothing can be saved right
 * now (a run, another change, a terminal command), or null. `onDone` gets the
 * sentence to show after a save or delete; the page's data is reloaded first.
 */
export function GlossaryEditDialog({
	novel,
	entry,
	changed,
	sourceLang,
	busy,
	onClose,
	onDone,
}: {
	novel: string;
	entry: (GlossaryEntry & { version: string }) | null;
	changed: boolean;
	sourceLang: string;
	busy: string | null;
	onClose: () => void;
	onDone: (message: string) => void;
}) {
	const router = useRouter();
	const [draft, setDraft] = useState<Draft>(entry ? draftOf(entry) : EMPTY);
	const [pending, setPending] = useState<"save" | "delete" | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const adding = entry === null;
	const set = (change: Partial<Draft>) => setDraft((prev) => ({ ...prev, ...change }));

	// One server call; the dialog stays open with the server's sentence when it is refused.
	async function call(kind: "save" | "delete", send: () => Promise<string>) {
		setPending(kind);
		setError(null);
		try {
			const message = await send();
			await router.invalidate();
			onDone(message);
		} catch (failure) {
			setError(problemText(failure));
			// The entry may have changed under the dialog: reload, so a new version shows (U56).
			await router.invalidate();
		} finally {
			setPending(null);
		}
	}

	const save = (event: FormEvent) => {
		event.preventDefault();
		void call("save", async () => {
			const saved = await saveGlossaryEntry({
				data: {
					novel,
					entry: {
						...draft,
						aliases: linesOf(draft.aliases),
						acceptedRenderings: linesOf(draft.acceptedRenderings),
						note: draft.note.trim() === "" ? null : draft.note,
						adding,
						version: entry?.version ?? null,
					},
				},
			});
			return savedText(saved.source, saved.rendering);
		});
	};

	const remove = () =>
		void call("delete", async () => {
			await deleteGlossaryEntry({ data: { novel, source: draft.source } });
			return deletedText(draft.source);
		});

	const locked = busy !== null || pending !== null;
	const notice = error ?? busy ?? (changed ? GLOSSARY_REFUSALS.changed : null);
	const formId = "glossary-edit-form";

	const actions = confirming ? (
		<>
			<Button
				key="keep"
				variant="quiet"
				onClick={() => setConfirming(false)}
				disabled={pending !== null}
			>
				Keep it
			</Button>
			<Button key="delete" variant="danger" onClick={remove} disabled={locked}>
				{pending === "delete" ? "Deleting…" : "Delete"}
			</Button>
		</>
	) : (
		<>
			{entry?.origin === "manual" && (
				<Button
					variant="quiet"
					className="mr-auto text-brick"
					onClick={() => setConfirming(true)}
					disabled={locked}
				>
					Delete…
				</Button>
			)}
			<Button variant="quiet" onClick={onClose}>
				Cancel
			</Button>
			<Button type="submit" form={formId} variant="primary" disabled={locked}>
				{pending === "save" ? "Saving…" : adding ? "Add" : "Save"}
			</Button>
		</>
	);

	return (
		<Dialog
			open
			onClose={onClose}
			title={
				adding ? (
					ADD_LABEL
				) : (
					<span lang={sourceLang} className="text-2xl">
						{entry.source}
					</span>
				)
			}
			actions={
				<div className="flex w-full flex-col gap-3">
					{notice !== null && (
						<p role="alert" className="text-brick text-sm">
							{notice}
						</p>
					)}
					<div className="flex justify-end gap-2">{actions}</div>
				</div>
			}
		>
			{confirming ? (
				<p className="text-base text-ink">{deleteConfirmText(draft.source)}</p>
			) : (
				<>
					<p className="text-ink-soft">{EDIT_INTRO}</p>
					{entry !== null && entry.origin !== "manual" && (
						<p className="text-muted">{LEARNED_ENTRY_NOTE}</p>
					)}
					<form id={formId} onSubmit={save} className="space-y-4 pt-1">
						{adding && (
							<Field label="As written in the raw chapters" hint={FIELD_HINTS.source}>
								{(props) => (
									<input
										{...props}
										lang={sourceLang}
										required
										value={draft.source}
										onChange={(event) => set({ source: event.target.value })}
										className={`${INPUT_CLASS} w-full text-base`}
									/>
								)}
							</Field>
						)}
						<Field label="In English" hint={FIELD_HINTS.rendering}>
							{(props) => (
								<input
									{...props}
									required
									value={draft.rendering}
									onChange={(event) => set({ rendering: event.target.value })}
									className={`${INPUT_CLASS} w-full font-serif text-base`}
								/>
							)}
						</Field>

						<div className="grid grid-cols-2 gap-4">
							<Field label="Kind">
								{(props) => (
									<select
										{...props}
										value={draft.type}
										onChange={(event) => {
											const type = event.target.value;
											if (keyOf(KIND_NAMES, type)) set({ type });
										}}
										className={`${INPUT_CLASS} w-full`}
									>
										{Object.entries(KIND_NAMES).map(([kind, name]) => (
											<option key={kind} value={kind}>
												{name}
											</option>
										))}
									</select>
								)}
							</Field>
							<Field label="Referred to as">
								{(props) => (
									<select
										{...props}
										value={draft.gender}
										onChange={(event) => {
											const gender = event.target.value;
											if (keyOf(GENDER_NAMES, gender)) set({ gender });
										}}
										className={`${INPUT_CLASS} w-full`}
									>
										{Object.entries(GENDER_NAMES).map(([value, name]) => (
											<option key={value} value={value}>
												{name}
											</option>
										))}
									</select>
								)}
							</Field>
						</div>

						<fieldset className="grid grid-cols-2 gap-x-4 gap-y-1.5">
							<legend className="mb-1 font-medium text-ink-soft text-sm">Status</legend>
							{(["locked", "provisional"] as const).map((status) => (
								<Choice
									key={status}
									type="radio"
									name="status"
									checked={draft.status === status}
									onChange={() => set({ status })}
									label={STATUS_NAMES[status]}
								>
									{STATUS_CHOICES[status]}
								</Choice>
							))}
						</fieldset>

						<div className="grid grid-cols-2 gap-4">
							<Field label="Also accepted in English" hint={FIELD_HINTS.accepted}>
								{(props) => (
									<textarea
										{...props}
										rows={2}
										value={draft.acceptedRenderings}
										onChange={(event) => set({ acceptedRenderings: event.target.value })}
										className={`${INPUT_CLASS} w-full resize-y`}
									/>
								)}
							</Field>
							<Field label="Other ways the raw chapters write it" hint={FIELD_HINTS.aliases}>
								{(props) => (
									<textarea
										{...props}
										lang={sourceLang}
										rows={2}
										value={draft.aliases}
										onChange={(event) => set({ aliases: event.target.value })}
										className={`${INPUT_CLASS} w-full resize-y`}
									/>
								)}
							</Field>
						</div>
						<details
							open={draft.allowShort || draft.note.trim() !== ""}
							className="rounded-md border border-rule px-3 py-2 [&[open]]:pb-3"
						>
							<summary className="cursor-pointer select-none font-medium text-ink-soft text-sm">
								{MORE_LABEL}
							</summary>
							<div className="mt-3 space-y-4">
								<Choice
									type="checkbox"
									checked={draft.allowShort}
									onChange={() => set({ allowShort: !draft.allowShort })}
									label="Match it even though it is short"
								>
									{FIELD_HINTS.allowShort}
								</Choice>
								<Field label="Note" hint={FIELD_HINTS.note}>
									{(props) => (
										<textarea
											{...props}
											rows={2}
											value={draft.note}
											onChange={(event) => set({ note: event.target.value })}
											className={`${INPUT_CLASS} w-full resize-y`}
										/>
									)}
								</Field>
							</div>
						</details>
					</form>
				</>
			)}
		</Dialog>
	);
}

// A radio button or checkbox with its label and a quieter line under it.
function Choice({
	type,
	name,
	checked,
	onChange,
	label,
	children,
}: {
	type: "radio" | "checkbox";
	name?: string;
	checked: boolean;
	onChange: () => void;
	label: string;
	children: ReactNode;
}) {
	return (
		<label className="flex cursor-pointer gap-2.5 rounded-md px-1 py-0.5">
			<input
				type={type}
				name={name}
				checked={checked}
				onChange={onChange}
				className="mt-1 accent-indigo"
			/>
			<span>
				<span className="text-ink">{label}</span>
				<span className="block text-muted">{children}</span>
			</span>
		</label>
	);
}
