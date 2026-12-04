// `/n/$novel/`: the pipeline page (DESIGN sections 9 and 10). The steps come
// from the layout's loader (`getNovel`); this page loads the novel's settings
// for the start dialogs. The clearance card shows above the steps while what
// was learned is set aside.

import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { useState } from "react";
import { getSettings } from "../../../api/novel.ts";
import { Banner } from "../../../components/banner.tsx";
import { ClearanceCard } from "../../../components/clearance-card.tsx";
import { useNovelEvents } from "../../../components/novel-events.tsx";
import { PipelineSteps } from "../../../components/pipeline.tsx";
import { StartDialog } from "../../../components/start-dialogs.tsx";
import { busyText, FAKE_FOLDER_TEXT, type StartCommand } from "../../../shared/words-pipeline.ts";

const layout = getRouteApi("/n/$novel");

/** The pipeline page. */
export const Route = createFileRoute("/n/$novel/")({
	loader: ({ params }) => getSettings({ data: { novel: params.novel } }),
	component: PipelinePage,
});

function PipelinePage() {
	const { novel } = Route.useParams();
	const settings = Route.useLoaderData();
	const { pipeline, lock, fakeEngine } = layout.useLoaderData();
	const { activity, last } = useNovelEvents();
	const [dialog, setDialog] = useState<StartCommand | null>(null);
	const busy = busyText(activity, lock?.alive === true && !lock.own);

	return (
		<div className="space-y-8">
			{pipeline.fakeFolder && !fakeEngine && <Banner tone="warn">{FAKE_FOLDER_TEXT}</Banner>}
			{pipeline.clearance && (
				<ClearanceCard
					clearance={pipeline.clearance}
					pipeline={pipeline}
					busy={busy}
					onStart={setDialog}
				/>
			)}
			<PipelineSteps novel={novel} pipeline={pipeline} busy={busy} end={last} onStart={setDialog} />
			<StartDialog
				command={dialog}
				novel={novel}
				pipeline={pipeline}
				settings={settings}
				busy={busy}
				onClose={() => setDialog(null)}
			/>
		</div>
	);
}
