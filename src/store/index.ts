// Public surface of the store package: the SQLite store, the workspace folder, the files
// Tsuzuki writes in it (managed.ts) and config parsing.

export { parseConfig } from "./config.ts";
export { NEEDS_UPGRADE, openStore } from "./db.ts";
export {
	isManaged,
	type ManagedOwner,
	novelPath,
	ownerFileAt,
	ownerFilesSentence,
	refuseLinkedFolder,
	removeManaged,
	withManagedFiles,
	writeManaged,
	writeStaged,
} from "./managed.ts";
export {
	initWorkspace,
	type LockStatus,
	lockStatus,
	novelRevision,
	openWorkspace,
	workspacePaths,
} from "./workspace.ts";
