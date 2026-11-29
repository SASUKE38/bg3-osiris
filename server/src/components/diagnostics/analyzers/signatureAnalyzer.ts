import { Diagnostic } from "vscode-languageserver";
import { AnalyzerBase } from "./analyzerBase";
import { ASTNode, ASTNodeKind, SignatureNode } from "../../../parser/ast/nodes";
import { unusedDatabaseWarningDiagnosticFactory } from "../message";

export class SignatureAnalyzer extends AnalyzerBase {
	async analyze(): Promise<Diagnostic[]> {
		const res: Diagnostic[] = [];
		const root = await this.resource.getRootNode();
		if (!root) return res;
		const readDatabases = await this.modManager.getReadDatabases();
		const writtenDatabases = await this.modManager.getWrittenDatabases();

		function doAnalysis(node: ASTNode, thisArg: SignatureAnalyzer) {
			for (const child of node.getNodeChildren()) {
				if (!child) continue;
				if (child.kind === ASTNodeKind.SIGNATURE_NODE) {
					thisArg.verifyDatabaseUses(child as SignatureNode, readDatabases, writtenDatabases, res);
				} else {
					doAnalysis(child, thisArg);
				}
			}
		}

		doAnalysis(root, this);
		return res;
	}

	private verifyDatabaseUses(
		child: SignatureNode,
		readDatabases: Set<string>,
		writtenDatabases: Set<string>,
		res: Diagnostic[]
	) {
		const name = child.name.toLowerCase();
		if (!readDatabases.has(name) && writtenDatabases.has(name)) {
			res.push(
				unusedDatabaseWarningDiagnosticFactory({ range: child.selectionRange, name: child.name, isRead: false })
			);
		} else if (readDatabases.has(name) && !writtenDatabases.has(name)) {
			res.push(
				unusedDatabaseWarningDiagnosticFactory({ range: child.selectionRange, name: child.name, isRead: true })
			);
		}
	}
}
