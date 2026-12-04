// One side's drop zone on the import page (DESIGN section 8): files dropped
// from Finder (folders included), a file picker and a folder picker. It only
// collects File objects; the page uploads them and the server decides what
// is kept, so nothing here is a safety rule.

import { type DragEvent, useId, useState } from "react";
import { ACCEPTED_TYPES, selectionText } from "../shared/words-import.ts";

// The type guards the browser's untyped entry tree needs.
const isFileEntry = (entry: FileSystemEntry): entry is FileSystemFileEntry => entry.isFile;
const isDirectoryEntry = (entry: FileSystemEntry): entry is FileSystemDirectoryEntry =>
	entry.isDirectory;

// Every file under a dropped entry. A directory reader hands out its entries in batches.
async function filesOf(entry: FileSystemEntry): Promise<File[]> {
	if (isFileEntry(entry)) {
		return [await new Promise<File>((resolve, reject) => entry.file(resolve, reject))];
	}
	if (!isDirectoryEntry(entry)) return [];
	const reader = entry.createReader();
	const entries: FileSystemEntry[] = [];
	for (;;) {
		const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
			reader.readEntries(resolve, reject),
		);
		if (batch.length === 0) break;
		entries.push(...batch);
	}
	return (await Promise.all(entries.map(filesOf))).flat();
}

// What was dropped: folders are walked when the browser offers entries, else the plain file list.
async function droppedFiles(transfer: DataTransfer): Promise<File[]> {
	const entries = [...transfer.items]
		.map((item) => item.webkitGetAsEntry())
		.filter((entry) => entry !== null);
	if (entries.length === 0) return [...transfer.files];
	return (await Promise.all(entries.map(filesOf))).flat();
}

// Finder's hidden files (.DS_Store, "._" copies) are never chapters; leaving them out keeps the result list clean.
const visible = (files: File[]) => files.filter((file) => !file.name.startsWith("."));

/**
 * A drop target for one side, with "Choose files" and "Choose a folder".
 * `files` is what is chosen now; `onChange` gets a new choice (or [] to clear).
 */
export function DropZone({
	title,
	files,
	onChange,
	disabled = false,
	footer,
}: {
	title: string;
	files: File[];
	onChange: (files: File[]) => void;
	disabled?: boolean;
	/** A line under the zone: what this side holds now. */
	footer?: string;
}) {
	const id = useId();
	const [over, setOver] = useState(false);

	const onDrop = async (event: DragEvent<HTMLElement>) => {
		event.preventDefault();
		setOver(false);
		if (disabled) return;
		onChange(visible(await droppedFiles(event.dataTransfer)));
	};
	const pick = (list: FileList | null) => {
		if (list) onChange(visible([...list]));
	};

	return (
		<section
			aria-labelledby={`${id}-title`}
			className="flex min-w-0 flex-col"
			// The whole column takes a drop, so missing the dashed box by a little still works.
			onDragOver={(event) => {
				event.preventDefault();
				if (!disabled) setOver(true);
			}}
			onDragLeave={(event) => {
				// Moving onto a child also fires dragleave; only leaving the column counts.
				const to = event.relatedTarget;
				if (!(to instanceof Node && event.currentTarget.contains(to))) setOver(false);
			}}
			onDrop={(event) => void onDrop(event)}
		>
			<h3 id={`${id}-title`} className="mb-2 font-serif text-ink text-lg">
				{title}
			</h3>
			<div
				className={`flex min-h-40 flex-1 flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed px-5 py-6 text-center transition-colors ${
					over
						? "border-indigo bg-indigo-soft"
						: files.length > 0
							? "border-indigo/50 bg-surface"
							: "border-rule bg-paper"
				} ${disabled ? "opacity-60" : ""}`}
			>
				{files.length === 0 ? (
					<p className="max-w-[22rem] text-ink-soft text-sm leading-relaxed">
						Drop an .epub here, or the chapter files (.txt, .md, .html), or their folder.
					</p>
				) : (
					<p className="font-medium text-ink text-sm">
						<span className="sr-only">Chosen: </span>
						{selectionText(files)}
					</p>
				)}
				<div className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm">
					<label
						className={`text-indigo underline-offset-4 ${disabled ? "" : "cursor-pointer hover:underline"}`}
					>
						Choose files
						<input
							type="file"
							multiple
							accept={ACCEPTED_TYPES}
							disabled={disabled}
							aria-label={`${title}: choose files`}
							className="sr-only"
							onChange={(event) => {
								pick(event.target.files);
								event.target.value = "";
							}}
						/>
					</label>
					<label
						className={`text-indigo underline-offset-4 ${disabled ? "" : "cursor-pointer hover:underline"}`}
					>
						Choose a folder
						<input
							// React has no prop for it; the DOM property is typed.
							ref={(input) => {
								if (input) input.webkitdirectory = true;
							}}
							type="file"
							disabled={disabled}
							aria-label={`${title}: choose a folder`}
							className="sr-only"
							onChange={(event) => {
								pick(event.target.files);
								event.target.value = "";
							}}
						/>
					</label>
					{files.length > 0 && (
						<button
							type="button"
							disabled={disabled}
							onClick={() => onChange([])}
							className="text-muted underline-offset-4 hover:text-ink hover:underline"
						>
							Clear
						</button>
					)}
				</div>
			</div>
			{footer && <p className="mt-2 text-muted text-sm">{footer}</p>}
		</section>
	);
}
