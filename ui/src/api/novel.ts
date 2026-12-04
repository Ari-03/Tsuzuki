// Read-only server functions for the novel pages. Each opens the workspace
// without the lock (reads work while a run or a CLI command holds it), calls
// one view from ui/src/server/views.ts and closes it again.

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { lockStatus } from "../../../src/app/index.ts";
import { novelDir, readNovel } from "../server/library.ts";
import { runtime } from "../server/runtime.ts";
import {
	alignmentView,
	evalReport,
	evalReports,
	exportView,
	importTitles,
	learnedView,
	pipelineView,
	revisionView,
	settingsView,
	workspaceSummary,
} from "../server/views.ts";

const NovelInput = z.object({ novel: z.string() });

/** The novel layout and pipeline page: summary, pipeline, who holds the lock, and the fake-engine flag. */
export const getNovel = createServerFn({ method: "GET" })
	.validator(NovelInput)
	.handler(({ data }) =>
		readNovel(data.novel, (workspace) => ({
			summary: workspaceSummary(data.novel, workspace),
			pipeline: pipelineView(workspace, runtime().engines()),
			lock: lockStatus(workspace.paths.root),
			fakeEngine: runtime().fake,
		})),
	);

/**
 * Who holds the novel's lock and the novel's revision, a string that changes
 * whenever anything in the novel may have (`revisionView`). No database is
 * opened, so an open page can ask every few seconds and reload its data when
 * the revision moved, whether this server, a terminal command or another
 * process changed the novel.
 */
export const getRevision = createServerFn({ method: "GET" })
	.validator(NovelInput)
	.handler(({ data }) => revisionView(novelDir(data.novel)));

/** The alignment page's groups. */
export const getAlignment = createServerFn({ method: "GET" })
	.validator(NovelInput)
	.handler(({ data }) => readNovel(data.novel, alignmentView));

/** The glossary page: glossary, style guide, voices and examples. */
export const getLearned = createServerFn({ method: "GET" })
	.validator(NovelInput)
	.handler(({ data }) => readNovel(data.novel, learnedView));

/** The titles an import receipt names, as they may be shown now; null for one that may not. */
export const getImportTitles = createServerFn({ method: "GET" })
	.validator(
		NovelInput.extend({
			chapters: z
				.array(z.object({ side: z.enum(["raw", "human"]), index: z.number().int().positive() }))
				.max(4),
		}),
	)
	.handler(({ data }) =>
		readNovel(data.novel, (workspace) => importTitles(workspace, data.chapters)),
	);

/** The eval runs that wrote a report, newest first. */
export const getEvalReports = createServerFn({ method: "GET" })
	.validator(NovelInput)
	.handler(({ data }) => readNovel(data.novel, evalReports));

/** One eval report, by run id. */
export const getEvalReport = createServerFn({ method: "GET" })
	.validator(NovelInput.extend({ runId: z.number().int().positive() }))
	.handler(({ data }) => readNovel(data.novel, (workspace) => evalReport(workspace, data.runId)));

/** The export page: the EPUB and the chapter counts. */
export const getExport = createServerFn({ method: "GET" })
	.validator(NovelInput)
	.handler(({ data }) => readNovel(data.novel, exportView));

/** The settings page: config, engine readiness, models, spend. No key ever. */
export const getSettings = createServerFn({ method: "GET" })
	.validator(NovelInput)
	.handler(({ data }) =>
		readNovel(data.novel, (workspace) => settingsView(workspace, runtime().engines())),
	);
