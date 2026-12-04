// Public surface of the store package: the SQLite store, the workspace folder, the files
// Tsuzuki writes in it (managed.ts) and config parsing.

export { parseConfig } from "./config.ts";
export { NEEDS_UPGRADE, openStore } from "./db.ts";
export {
	type ManagedOwner,
	novelPath,
	removeManaged,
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
