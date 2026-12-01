import { Connection, Position, ServerCapabilities, TextEdit } from "vscode-languageserver";
import { ComponentBase } from "../componentBase";
import { Mod } from "../mods/mod";
import { join, sep } from "path";
import {
	collectAttributes,
	findNodeChild,
	findRegion,
	findRegionChild,
	getNodeChildren,
	LSXMLParserFactory,
	ParseLSXML
} from "../utils/lsXML";
import {
	ModMetaModuleInfo,
	ModMetaModuleShortDesc,
	ModMetaPublishVersion,
	ModMetaScript,
	ModMetaScriptParameter
} from "../mods/modMeta";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { ResourceKind } from "../mods/resource/resource";
import { decodePath, encodePath, replaceFinalPathPart } from "../utils/pathUtils";
import { SignatureCollection } from "../mods/signature";
import {
	notificationFilesChanged,
	notificationModInitializing,
	notificationModReady,
	requestAddStoryTreeNode,
	RequestAddStoryTreeNodeParams,
	RequestAddStoryTreeNodeResult,
	requestDeleteStoryTreeNode,
	RequestDeleteStoryTreeNodeParams,
	requestGetInheritedGoalContent,
	RequestGetInheritedGoalContentParams,
	RequestGetInheritedGoalContentResult,
	requestGetRootFolder,
	requestGetStoryTreeNodeChildren,
	RequestGetStoryTreeNodeChildrenParams,
	RequestGetStoryTreeNodeChildrenResult,
	requestGetStoryTreeNodePath,
	RequestGetStoryTreeNodePathParams,
	RequestGetStoryTreeNodePathResult,
	RequestGetRootFolderResult,
	requestMoveStoryTreeNode,
	RequestMoveStoryTreeNodeParams,
	requestOverrideStoryTreeNode,
	RequestOverrideStoryTreeNodeParams,
	RequestOverrideStoryTreeNodeResult,
	requestRefreshStoryTree,
	requestRenameStoryTreeNode,
	RequestRenameStoryTreeNodeParams,
	requestTestStoryTreeName,
	RequestTestStoryTreeNameParams,
	RequestTestStoryTreeNameResult
} from "bg3-osiris-shared";
import { extractFromPak } from "../utils/edge";
import { ASTNodeKind, GoalNode, StringNode } from "../parser/ast/nodes";
import { GoalResource } from "../mods/resource/goalResource";
import { FSWatcher, watch } from "chokidar";
import PromiseQueue from "promise-queue";
import waitUntil from "async-wait-until";

/**
 * Server component that manages mod loading and tracking.
 */
export class ModManager extends ComponentBase {
	mod?: Mod;
	watcher?: FSWatcher;
	queue = new PromiseQueue(Infinity, Infinity, {
		onEmpty: () => {
			this.refreshDefinedSignatures();
		}
	});
	definedSignatures = new SignatureCollection();
	isRefreshingSignatures = false;

	fileToSignatureMap = new Map<string, Set<string>>();
	signatureToFileMap = new Map<string, Set<string>>();

	private readonly xmlParser = LSXMLParserFactory();

	async initializeComponent(connection: Connection): Promise<void> {
		connection.onRequest(requestGetInheritedGoalContent, this.handleGetInheritedGoalContent);
		connection.onRequest(requestGetStoryTreeNodeChildren, this.handleGetStoryTreeNodeChildren);
		connection.onRequest(requestGetStoryTreeNodePath, this.handleGetStoryTreeNodePath);
		connection.onRequest(requestTestStoryTreeName, this.handleTestStoryTreeName);
		connection.onRequest(requestRefreshStoryTree, this.handleRefreshStoryTree);
		connection.onRequest(requestAddStoryTreeNode, this.handleAddStoryTreeNode);
		connection.onRequest(requestOverrideStoryTreeNode, this.handleOverrideStoryTreeNode);
		connection.onRequest(requestDeleteStoryTreeNode, this.handleDeleteStoryTreeNode);
		connection.onRequest(requestRenameStoryTreeNode, this.handleRenameStoryTreeNode);
		connection.onRequest(requestMoveStoryTreeNode, this.handleMoveStoryTreeNode);

		const rootFolder = (
			(await this.server.connection.sendRequest(requestGetRootFolder)) as RequestGetRootFolderResult
		).folder;

		if (rootFolder) {
			this.mod = (await this.createModFromPath(decodePath(rootFolder))) as Mod;

			if (this.mod) {
				this.watcher = watch(join(this.mod.path, this.mod.goalSubdirectory), { depth: 0, ignoreInitial: true });
				this.watcher.on("add", this.handleCreateFile);
				this.watcher.on("unlink", this.handleDeleteFile);
			}
		}
		this.server.diagnosticManager.installHandlers();
	}

	getCapabilities(): Partial<ServerCapabilities> {
		return {};
	}

	private handleDeleteFile = async (path: string) => {
		if (!/^.*\.txt$/.test(path)) return;
		const resource = this.findGoalResource(path);
		if (!resource) return;

		const signatures = this.fileToSignatureMap.get(path);
		this.fileToSignatureMap.delete(path);
		if (signatures) {
			for (const signature of signatures) {
				this.signatureToFileMap.get(signature)?.delete(path);
			}
		}

		if (!this.mod) return;
		const name = path.split(sep).pop();
		if (name) {
			await this.mod.storyTree.deleteStoryTreeNode(name.substring(0, name.length - 4));
		}

		this.mod.removeGoalResource(path, "path");

		this.server.diagnosticManager.clearResourceDiagnostics(resource);
		this.server.connection.sendNotification(notificationFilesChanged);
	};

	private handleCreateFile = async (path: string) => {
		if (!/^.*\.txt$/.test(path)) return;
		if (!this.mod) return;

		const name = path.split(sep).pop();
		if (!name) return;
		if (this.findGoalResource(path)) return;
		const resource = await this.createResource(name, path);
		if (!resource) return;

		const trimmedName = name.substring(0, name.length - 4);
		if (!this.mod.storyTree.nodeMapping.has(trimmedName)) {
			this.mod.storyTree.addStoryTreeNode(
				resource.parents,
				trimmedName,
				(await this.mod.storyTree.getStoryTreeNodeChildren(name)).map((value) => value.node)
			);
		}

		this.server.diagnosticManager.handleDiagnostics(resource.getTextDocument());
		this.server.connection.sendNotification(notificationFilesChanged);
	};

	private readonly handleGetInheritedGoalContent = async (
		params: RequestGetInheritedGoalContentParams
	): Promise<RequestGetInheritedGoalContentResult> => {
		const owner = this.mod?.getInheritedGoalOwner(params.goalName);
		if (!owner) {
			return { content: undefined };
		}

		try {
			const extractedFile = (
				await extractFromPak(owner.path, `${owner.internalPath}/Story/RawFiles/Goals/${params.goalName}.txt`)
			).OutputPaths[0];
			if (!extractedFile) return { content: undefined };

			const content = readFileSync(extractedFile, { encoding: "utf-8" });
			rmSync(extractedFile);
			return { content };
		} catch (error) {
			this.server.connection.window.showErrorMessage(
				`An error occurred getting content for ${params.goalName}. Goal content cannot be shown.`
			);
			console.error(`An error occurred getting content for ${params.goalName}: ${error}`);
		}

		return { content: undefined };
	};

	//#region Story Tree

	/**
	 * The handler for the {@link requestGetStoryTreeNodeChildren} request.
	 * Fetches the children for a given story tree node.
	 *
	 * @param params The {@link RequestGetStoryTreeNodeChildrenParams} for the request.
	 * @returns A {@link RequestGetStoryTreeNodeChildrenResult} instance.
	 */
	private readonly handleGetStoryTreeNodeChildren = async (
		params: RequestGetStoryTreeNodeChildrenParams
	): Promise<RequestGetStoryTreeNodeChildrenResult> => {
		if (!this.mod) return { children: [] };
		return { children: await this.mod.storyTree.getStoryTreeNodeChildren(params.name) };
	};

	/**
	 * The handler for the {@link requestGetStoryTreeNodePath} request.
	 * Gets the path for a given story tree node.
	 *
	 * @param params The {@link RequestGetStoryTreeNodePathParams} for the request.
	 * @returns A {@link RequestGetStoryTreeNodePathResult} instance.
	 */
	private readonly handleGetStoryTreeNodePath = async (
		params: RequestGetStoryTreeNodePathParams
	): Promise<RequestGetStoryTreeNodePathResult> => {
		if (!this.mod) return { path: null };
		const path = this.mod.getGoalResource(`${params.name}.txt`, "name")?.path;
		return { path: path ? encodePath(path) : path };
	};

	/**
	 * The handler for the {@link requestTestStoryTreeName} request.
	 * Determines if a given name is valid for a story tree node. That is,
	 * checks if the name is unique, contains only _, -, and alphanumeric characters,
	 * and is not empty.
	 *
	 * @param params The {@link RequestTestStoryTreeNameParams} for the request.
	 * @returns A {@link RequestTestStoryTreeNameResult} instance.
	 */
	private readonly handleTestStoryTreeName = (
		params: RequestTestStoryTreeNameParams
	): RequestTestStoryTreeNameResult => {
		if (!this.mod) return { reason: "No mod is loaded." };
		if (params.name.length === 0) return { reason: "The goal name cannot be empty." };
		if (!/^[A-Za-z0-9_-]+$/.test(params.name))
			return { reason: "The goal name can only contain _, -, and alphanumeric characters." };
		if (this.mod.getGoalResource(`${params.name}.txt`, "name") || this.mod.getInheritedGoalOwner(params.name))
			return { reason: "The goal's name must be unique." };
		return { reason: "" };
	};

	/**
	 * The handler for the {@link requestRefreshStoryTree} request.
	 * Recreates the story tree for this mod.
	 */
	private readonly handleRefreshStoryTree = async () => {
		if (!this.mod) return;
		this.mod.storyTree.createTree(this.mod.getAllGoals(), this.mod.getAllDependencies());
	};

	/**
	 * The handler for the {@link requestAddStoryTreeNode} request.
	 * Writes a new file to the mod's goal path with initial Osiris.
	 *
	 * @param params The {@link RequestAddStoryTreeNodeParams} for the request.
	 * @returns A {@link RequestAddStoryTreeNodeResult} instance.
	 */
	private readonly handleAddStoryTreeNode = async (
		params: RequestAddStoryTreeNodeParams
	): Promise<RequestAddStoryTreeNodeResult> => {
		// Creating the node and resource is handled by file watcher listener this.handleCreateFile
		if (!this.mod) return {};
		const path = join(this.mod.path, this.mod.goalSubdirectory, `${params.name}.txt`);
		const content = `Version 1\r\nSubGoalCombiner SGC_AND\r\nINITSECTION\r\n\r\nKBSECTION\r\n\r\nEXITSECTION\r\n\r\nENDEXITSECTION\r\n${params.parent === "" ? "" : `ParentTargetEdge "${params.parent}"`}`;
		writeFileSync(path, content, { encoding: "utf-8" });
		return { path };
	};

	/**
	 * The handler for the {@link requestOverrideStoryTreeNode} request.
	 * Overrides a given goal. Extracts the .txt file from the dependency pak
	 * and writes a copy to the goal's mod goal path.
	 *
	 * @param params The {@link RequestOverrideStoryTreeNodeParams} for the request.
	 * @returns A {@link RequestOverrideStoryTreeNodeResult} instance.
	 */
	private readonly handleOverrideStoryTreeNode = async (
		params: RequestOverrideStoryTreeNodeParams
	): Promise<RequestOverrideStoryTreeNodeResult> => {
		if (!this.mod) return { success: false };
		const dependency = this.mod.getInheritedGoalOwner(params.name);
		if (!dependency) return { success: false };
		const file = await extractFromPak(
			dependency.path,
			`${dependency.internalPath}/Story/RawFiles/Goals/${params.name}.txt`
		);
		if (file.OutputPaths[0]) {
			copyFileSync(file.OutputPaths[0], join(this.mod.path, this.mod.goalSubdirectory, `${params.name}.txt`));
			await this.createResource(
				`${params.name}.txt`,
				join(this.mod.path, this.mod.goalSubdirectory, `${params.name}.txt`)
			);
			return { success: true };
		}
		return { success: false };
	};

	/**
	 * The handler for the {@link requestDeleteStoryTreeNode} request.
	 * Deletes a goal from the mod.
	 *
	 * @param params The {@link RequestDeleteStoryTreeNodeParams} for the request.
	 */
	private readonly handleDeleteStoryTreeNode = async (params: RequestDeleteStoryTreeNodeParams) => {
		if (!this.mod) return;
		rmSync(join(this.mod.path, this.mod.goalSubdirectory, `${params.name}.txt`));
	};

	/**
	 * The handler for the {@link requestRenameStoryTreeNode} request.
	 * Renames a goal in the mod. That is, renames the story tree node and file
	 * in the mod's goal path.
	 *
	 * @param params The {@link RequestRenameStoryTreeNodeParams} for the request.
	 */
	private readonly handleRenameStoryTreeNode = async (params: RequestRenameStoryTreeNodeParams) => {
		if (!this.mod) return;
		const resource = this.mod.getGoalResource(`${params.oldName}.txt`, "name");
		if (!resource) return;

		const children = this.mod.storyTree.nodeMapping.get(params.oldName)?.children;
		if (children) {
			for (const child of children) {
				if (!child.data || !this.mod.getGoalResource(`${child.data.name}.txt`, "name")) {
					this.server.connection.window.showErrorMessage("Goals with inherited children cannot be renamed.");
					return;
				}
			}
		}

		await this.mod.storyTree.renameStoryTreeNode(params.targetName, params.oldName);
		const newPath = replaceFinalPathPart(resource.path, params.targetName);
		renameSync(resource.path, newPath);
		resource.name = `${params.targetName}.txt`;
		resource.path = newPath;

		if (children) {
			const childResources = children.map((value) => {
				if (!value.data) return;
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
				const resource = this.mod!.getGoalResource(`${value.data.name}.txt`, "name");
				return resource;
			});
			const edits: Record<string, TextEdit[]> = {};
			for (const resource of childResources) {
				const footer = ((await resource?.getRootNode()) as GoalNode).footer;
				if (!resource || resource.kind !== ResourceKind.Goal || !footer) continue;
				for (const parent of footer.parents) {
					if (parent.kind !== ASTNodeKind.STRING_NODE || (parent as StringNode).value !== params.oldName)
						continue;
					const edit = await this.getParentTargetEdgeRenameEdit(
						resource as GoalResource,
						params.targetName,
						params.oldName
					);
					if (!edit) continue;
					Object.assign(edits, edit);
				}
			}
			this.server.connection.workspace.applyEdit({ changes: edits });
		}
	};

	/**
	 * The handler for the {@link requestMoveStoryTreeNode} request.
	 * Changes a goal's parent. That is, the story tree node and associated
	 * file are changed to point to the new parent.
	 *
	 * @param params The {@link RequestMoveStoryTreeNodeParams} for the request.
	 */
	private readonly handleMoveStoryTreeNode = async (params: RequestMoveStoryTreeNodeParams) => {
		if (!this.mod) return;
		await this.mod.storyTree.moveStoryTreeNode(params.targetName, params.sourceName);
		const resource = this.mod.getGoalResource(`${params.sourceName}.txt`, "name");
		if (!resource || resource.kind !== ResourceKind.Goal) return;
		const edit = await this.getParentTargetEdgeMoveEdit(resource as GoalResource, params.targetName);
		if (!edit) return;
		this.server.connection.workspace.applyEdit({ changes: edit });
	};

	private async getParentTargetEdgeMoveEdit(resource: GoalResource, targetName: string) {
		const edit: Record<string, TextEdit[]> = {};
		const root = (await resource.getRootNode()) as GoalNode;
		const encodedPath = encodePath(resource.path);
		edit[encodedPath] = [];
		if (root.footer) {
			edit[encodedPath].push(TextEdit.del(root.footer.range));
		}
		if (targetName !== "") {
			const position = root.footer ? root.footer.range.start : Position.create(root.exit.range.end.line + 1, 0);
			edit[encodedPath].push(TextEdit.insert(position, `ParentTargetEdge "${targetName}"`));
		}
		resource.invalidate();
		return edit;
	}

	private async getParentTargetEdgeRenameEdit(resource: GoalResource, targetName: string, oldName: string) {
		const edit: Record<string, TextEdit[]> = {};
		const root = (await resource.getRootNode()) as GoalNode;
		if (!root.footer) return edit;
		const encodedPath = encodePath(resource.path);
		edit[encodedPath] = [];

		for (const parent of root.footer.parents) {
			if (parent.kind !== ASTNodeKind.STRING_NODE || (parent as StringNode).value !== oldName) continue;
			const range = (parent as StringNode).selectionRange;
			range.end.character -= 1;
			range.start.character += 1;
			edit[encodedPath].push(TextEdit.replace(range, targetName));
		}

		resource.invalidate();
		return edit;
	}

	//#endregion

	//#region Resource Fetching

	/**
	 * Locates a {@link Resource} associated with a given path.
	 *
	 * @param path The path of the {@link Resource} to find. It is recommended to normalize the path first.
	 * @returns The {@link Resource} pointed to by the path, or `undefined` if it does not exist.
	 */
	findGoalResource(path: string): GoalResource | undefined {
		if (this.mod) {
			const file = this.mod.getGoalResource(path);
			if (file) return file;
		}
	}

	getAllResources(): GoalResource[] {
		if (this.mod) {
			return this.mod.getAllGoals();
		}
		return [];
	}

	async createResource(name: string, path: string) {
		if (this.mod) {
			return await this.mod.createGoalResource(name, path);
		}
	}

	async getAllConstants() {
		const res = new Set<string>();
		if (!this.mod) return res;
		for (const resource of this.mod.getAllGoals()) {
			for (const key of (await resource.getData("constants")).keys()) {
				res.add(key);
			}
		}
		return res;
	}

	async getAllStrings() {
		const res = new Set<string>();
		if (!this.mod) return res;
		for (const resource of this.mod.getAllGoals()) {
			(await resource.getData("strings")).forEach((value) => res.add(value));
		}
		return res;
	}

	//#endregion

	//#region Signature Processing
	// TODO: Make inherited signatures not reload at every call to get databases and get signatures

	async getReadDatabases(): Promise<Set<string>> {
		return await this.getDatabases("readDatabases");
	}

	async getWrittenDatabases(): Promise<Set<string>> {
		return await this.getDatabases("writtenDatabases");
	}

	private async getDatabases(field: "readDatabases" | "writtenDatabases"): Promise<Set<string>> {
		await waitUntil(() => !this.isRefreshingSignatures);
		const res = new Set<string>();
		if (!this.mod) return res;

		for (const resource of this.mod.getAllGoals()) {
			(await resource.getData(field)).forEach((value) => res.add(value));
		}

		for (const database of this.mod.inheritedDatabases.entries()) {
			res.add(database[0].substring(0, database[0].length - 2));
		}

		return res;
	}

	async getAllDefinedSignatures(): Promise<SignatureCollection> {
		await waitUntil(() => !this.isRefreshingSignatures);
		return this.definedSignatures;
	}

	async refreshDefinedSignatures() {
		this.isRefreshingSignatures = true;
		const res = new SignatureCollection();
		if (!this.mod) return res;

		res.merge(this.mod.inheritedDatabases);
		res.merge(this.mod.inheritedSignatures);

		for (const resource of this.mod.getAllGoals()) {
			res.merge(await resource.getData("signatures"));
		}

		for (const resource of this.mod.getAllGoals()) {
			res.merge(await resource.mergeSignatureSectionSignatures(res));
		}

		this.definedSignatures = res;
		this.isRefreshingSignatures = false;
	}

	async updateSignatures(path: string, referencedSignatures: Set<string>) {
		function addEntries(signatureSet: Set<string>, map: Map<string, Set<string>>) {
			for (const entry of map) {
				entry[1].delete(path);
			}

			for (const signature of signatureSet) {
				if (!map.has(signature)) {
					map.set(signature, new Set<string>());
				}
				(map.get(signature) as Set<string>).add(path);
			}
		}

		this.fileToSignatureMap.set(path, new Set<string>(referencedSignatures));
		addEntries(referencedSignatures, this.signatureToFileMap);
	}

	//#endregion

	//#region Mod Creation

	/**
	 * Loads a mod from a given path.
	 *
	 * @param path The path of the mod to load. Should contain the mod's meta.lsx.
	 */
	async createModFromPath(path: string): Promise<Mod | undefined> {
		const meta = this.readModMeta(join(path, "meta.lsx"));
		return await this.createMod(path, meta);
	}

	/**
	 * Loads a mod from a given path and {@link ModMetaModuleInfo}.
	 *
	 * @param meta The {@link ModMetaModuleInfo} of the mod to load.
	 * @param path The path to the mod directory to load. Should contain the mod's meta.lsx.
	 * @returns The loaded {@link Mod}.
	 */
	private async createMod(path: string, meta?: ModMetaModuleInfo): Promise<Mod> {
		const mod = new Mod(path, this, meta);
		this.server.connection.sendNotification(notificationModInitializing, { title: path.split(sep).pop() });
		const diagnosticCap: number = await this.server.connection.workspace.getConfiguration(
			"bg3Osiris.maximumNumberOfGoalsForInitialDiagnostics"
		);
		mod.initialize().then(async () => {
			await this.refreshDefinedSignatures();
			if (mod.getAllGoals().length <= diagnosticCap) {
				await Promise.all(
					mod
						.getAllGoals()
						.map((value) => this.server.diagnosticManager.handleDiagnostics(value.getTextDocument()))
				);
			}
			this.server.connection.sendNotification(notificationModReady);
		});
		return mod;
	}

	/**
	 * Retrieves metadata associated with a given mod directory.
	 *
	 * @param path The path to the mod whose metadata should be loaded. Should contain the mod's meta.lsx.
	 * @returns The mod's metadata as a {@link ModMetaModuleInfo}.
	 */
	readModMeta(path: string): ModMetaModuleInfo | undefined {
		if (!existsSync(path)) return undefined;

		try {
			const meta: Partial<ModMetaModuleInfo> = {};
			meta.dependencies = [];
			meta.scripts = [];
			const rootNode = findRegionChild(findRegion(ParseLSXML(this.xmlParser, path), "Config"), "root");

			const moduleInfo = findNodeChild(rootNode, "ModuleInfo");
			if (!moduleInfo) return undefined;

			Object.assign(meta, collectAttributes<ModMetaModuleInfo>(moduleInfo));

			for (const dependency of getNodeChildren(findNodeChild(rootNode, "Dependencies"))) {
				meta.dependencies.push(collectAttributes<ModMetaModuleShortDesc>(dependency));
			}

			const publishVersion = findNodeChild(moduleInfo, "PublishVersion");
			if (publishVersion) {
				meta.publishVersion = collectAttributes<ModMetaPublishVersion>(publishVersion);
			}

			const scripts = findNodeChild(moduleInfo, "Scripts");
			if (scripts) {
				for (const script of getNodeChildren(scripts)) {
					const scriptObj = collectAttributes<ModMetaScript>(script);
					scriptObj.parameters = [];
					for (const parameters of getNodeChildren(script)) {
						for (const parameter of getNodeChildren(parameters)) {
							scriptObj.parameters.push(collectAttributes<ModMetaScriptParameter>(parameter));
						}
					}
					meta.scripts.push(scriptObj);
				}
			}
			return meta as ModMetaModuleInfo;
		} catch (e) {
			console.error(e);
		}
	}
}

//#endregion
