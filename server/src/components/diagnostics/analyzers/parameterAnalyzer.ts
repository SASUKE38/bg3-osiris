import { Diagnostic } from "vscode-languageserver";
import { AnalyzerBase } from "./analyzerBase";
import {
	ASTNode,
	ASTNodeKind,
	ComparisonNode,
	IdentifierNode,
	NumberNode,
	NumberNodeKind,
	ParameterNode,
	RuleNode,
	SignatureNode,
	SignatureSectionNode,
	TypeEnumMemberNode
} from "../../../parser/ast/nodes";
import { SignatureCollection } from "../../../mods/signature";
import {
	castToUnrelatedGuidAliasDiagnostiFactory,
	castToUnrelatedTypeDiagnosticFactory,
	localTypeMismatchDiagnosticFactory,
	paramNotBoundDiagnosticFactory,
	unresolvedEnumMemberDiagnosticFactory,
	unresolvedSignatureDiagnosticFactory
} from "../message";
import { getParameterBinding } from "../../../utils/signatureUtils";

class BoundParameterMapping {
	private readonly map: Map<string, string>;

	constructor(iterable?: Iterable<readonly [string, string]> | null | undefined) {
		this.map = new Map(iterable);
	}

	get(key: string) {
		return this.map.get(key.toLowerCase());
	}

	has(key: string) {
		return this.map.has(key.toLowerCase());
	}

	set(key: string, type: string) {
		this.map.set(key.toLowerCase(), type);
	}
}

export class ParameterAnalyzer extends AnalyzerBase {
	async analyze(): Promise<Diagnostic[]> {
		const res: Diagnostic[] = [];
		const root = await this.resource.getRootNode();
		if (!root) return res;
		const signatures = await this.modManager.getAllDefinedSignatures();

		function doAnalysis(node: ASTNode, thisArg: ParameterAnalyzer) {
			for (const child of node.getNodeChildren()) {
				if (!child) continue;
				if (child.kind === ASTNodeKind.RULE_NODE) {
					thisArg.verifyParameterBinding(child as RuleNode, signatures, res);
					thisArg.verifyConstantTypes((child as RuleNode).getRuleSignatures(), signatures, res);
					thisArg.verifyRelatedGuidAliasCasts(child as RuleNode, signatures, res);
					thisArg.verifyRelatedTypeCasts(child as RuleNode, signatures, res);
				} else if (child.kind === ASTNodeKind.SIGNATURE_SECTION_NODE) {
					thisArg.verifyConstantTypes((child as SignatureSectionNode).content, signatures, res);
				} else {
					doAnalysis(child, thisArg);
				}
			}
		}

		doAnalysis(root, this);
		return res;
	}

	//#region ParamNotBound
	// ParamNotBound 24
	private verifyParameterBinding(rule: RuleNode, signatures: SignatureCollection, res: Diagnostic[]) {
		const parameters = new BoundParameterMapping([["_", "UNKNOWN"]]);
		parameters.set("_", "UNKNOWN");
		const functions = [rule.call, ...rule.conditions, ...rule.actions];
		const actionStartIndex = rule.conditions.length + 1;
		for (let i = 0; i < functions.length; i++) {
			const node = functions[i];
			if (node.kind === ASTNodeKind.SIGNATURE_NODE) {
				this.verifyParameterBindingInSignature(
					node as SignatureNode,
					rule,
					signatures,
					parameters,
					i,
					actionStartIndex,
					res
				);
				this.verifyVariableTypes(node as SignatureNode, signatures, parameters, res);
			} else {
				this.verifyParameterBindingInComparison(node as ComparisonNode, parameters, res);
			}
		}
	}

	private verifyParameterBindingInSignature(
		node: SignatureNode,
		rule: RuleNode,
		signatures: SignatureCollection,
		parameters: BoundParameterMapping,
		i: number,
		actionStartIndex: number,
		res: Diagnostic[]
	) {
		const signature = signatures.get(node);
		if (!signature || signature.parameters.length !== node.parameters.length) return;
		for (let j = 0; j < signature.parameters.length; j++) {
			const parameterNode = node.parameters[j];
			if (
				parameterNode.content.kind !== ASTNodeKind.IDENTIFIER_NODE ||
				!(parameterNode.content as IdentifierNode).value.startsWith("_")
			)
				continue;
			const isOut = signature.isOutParameter(j);
			const isDeletion = node.isDeletion;

			// A parameter in an out query slot
			if (isOut && !isDeletion) {
				parameters.set(
					(parameterNode.content as IdentifierNode).value,
					parameterNode.type ? parameterNode.type.value : signature.parameters[j]
				);
			} else if (
				// THEN section cannot bind
				i >= actionStartIndex ||
				// NOT does not bind
				isDeletion ||
				// Databases and events always bind
				(signature.type !== "Database" &&
					signature.type !== "Event" &&
					// PROCs and QRYs bind if they are the call
					!(rule.type === "PROC" && i === 0 && signature.type === "Proc") &&
					!(rule.type === "QRY" && i === 0 && signature.type === "UserQuery") &&
					!isOut)
			) {
				if (!parameters.has((parameterNode.content as IdentifierNode).value)) {
					res.push(
						paramNotBoundDiagnosticFactory({
							range: parameterNode.selectionRange,
							name: (parameterNode.content as IdentifierNode).value,
							isPlaceholder: false
						})
					);
				} else if (
					signature.type !== "Database" &&
					!(isDeletion && (signature.type === "Query" || signature.type === "SysQuery")) &&
					(parameterNode.content as IdentifierNode).value === "_"
				) {
					res.push(
						paramNotBoundDiagnosticFactory({
							range: parameterNode.selectionRange,
							name: (parameterNode.content as IdentifierNode).value,
							isPlaceholder: true
						})
					);
				}
			} else {
				if (i < actionStartIndex && !isDeletion) {
					parameters.set(
						(parameterNode.content as IdentifierNode).value,
						parameterNode.type ? parameterNode.type.value : signature.parameters[j]
					);
				}
			}
		}
	}

	private verifyParameterBindingInComparison(
		node: ComparisonNode,
		boundParameters: BoundParameterMapping,
		res: Diagnostic[]
	) {
		for (const operand of node.getNodeChildren()) {
			if (operand?.kind !== ASTNodeKind.IDENTIFIER_NODE) continue;
			if ((operand as IdentifierNode).value.startsWith("_")) {
				if ((operand as IdentifierNode).value === "_") {
					res.push(
						paramNotBoundDiagnosticFactory({
							range: operand.selectionRange,
							name: (operand as IdentifierNode).value,
							isPlaceholder: true
						})
					);
				} else if (!boundParameters.has((operand as IdentifierNode).value)) {
					res.push(
						paramNotBoundDiagnosticFactory({
							range: operand.selectionRange,
							name: (operand as IdentifierNode).value,
							isPlaceholder: false
						})
					);
				}
			}
		}
	}

	//#endregion

	//#region LocalTypeMismatch
	// LocalTypeMismatch 11
	private verifyVariableTypes(
		node: SignatureNode,
		signatures: SignatureCollection,
		parameters: BoundParameterMapping,
		res: Diagnostic[]
	) {
		const signature = signatures.get(node);
		if (!signature || signature.parameters.length != node.parameters.length) return;
		for (let j = 0; j < signature.parameters.length; j++) {
			if (
				node.parameters[j].content.kind !== ASTNodeKind.IDENTIFIER_NODE ||
				(node.parameters[j].content as IdentifierNode).value === "_"
			)
				continue;
			const actualParameter = node.parameters[j];
			const expectedParameter = signature.parameters[j];
			if (!(actualParameter.content as IdentifierNode).value.startsWith("_")) continue;
			if (expectedParameter === "") {
				res.push(unresolvedSignatureDiagnosticFactory({ range: node.selectionRange, name: node.name }));
				return;
			}

			const boundType = parameters.get((actualParameter.content as IdentifierNode).value);
			if (!boundType) continue;
			const { mod } = this.modManager;
			if (!mod) continue;

			const actualType = actualParameter.type ? actualParameter.type.value : boundType;
			const typeA = mod.inheritedTypes.get(actualType);
			const typeB = mod.inheritedTypes.get(expectedParameter);
			if (!typeA || !typeB) continue;

			if (!mod.areAliasTypes(typeA, typeB)) {
				if (actualParameter.type) {
					res.push(
						localTypeMismatchDiagnosticFactory({
							range: actualParameter.type.selectionRange,
							actualName: actualType,
							expectedName: expectedParameter
						})
					);
				} else {
					res.push(
						localTypeMismatchDiagnosticFactory({
							range: actualParameter.selectionRange,
							actualName: typeA.name,
							expectedName: expectedParameter
						})
					);
				}
			}
		}
	}

	private verifyConstantTypes(signatureNodes: SignatureNode[], signatures: SignatureCollection, res: Diagnostic[]) {
		for (const node of signatureNodes) {
			if (node.kind !== ASTNodeKind.SIGNATURE_NODE) continue;
			const signature = signatures.get(node as SignatureNode);
			if (!signature || signature.parameters.length !== (node as SignatureNode).parameters.length) return;

			for (let i = 0; i < (node as SignatureNode).parameters.length; i++) {
				const parameterNode = (node as SignatureNode).parameters[i];

				// if (signature.parameters[i] === "") {
				// 	res.push(unresolvedSignatureDiagnosticFactory({ range: node.selectionRange, name: node.name }));
				// 	return;
				// }

				let searchType = "UNKNOWN";

				if (parameterNode.type) {
					if (
						parameterNode.content.kind === ASTNodeKind.IDENTIFIER_NODE &&
						(parameterNode.content as IdentifierNode).value.startsWith("_")
					)
						continue;
					searchType = parameterNode.type.value;
				} else {
					switch (parameterNode.content.kind) {
						case ASTNodeKind.IDENTIFIER_NODE:
							if ((parameterNode.content as IdentifierNode).value.startsWith("_")) continue;
							searchType = "GUIDSTRING";
							break;
						case ASTNodeKind.STRING_NODE:
							searchType = "STRING";
							break;
						case ASTNodeKind.NUMBER_NODE:
							if ((parameterNode.content as NumberNode).numberKind === NumberNodeKind.Integer)
								searchType = "INTEGER";
							if ((parameterNode.content as NumberNode).numberKind === NumberNodeKind.Integer64)
								searchType = "INTEGER64";
							if ((parameterNode.content as NumberNode).numberKind === NumberNodeKind.Real)
								searchType = "REAL";
							break;
						case ASTNodeKind.TYPE_ENUM_MEMBER_NODE: {
							searchType = (parameterNode.content as TypeEnumMemberNode).member.toLowerCase();
							const enums = this.modManager.mod?.inheritedEnums.get(
								(parameterNode.content as TypeEnumMemberNode).type
							);
							if (!enums?.members.find((value) => value.toLowerCase() === searchType)) {
								res.push(
									unresolvedEnumMemberDiagnosticFactory({
										range: parameterNode.selectionRange,
										memberName: searchType
									})
								);
							}
							break;
						}
					}
				}

				const { mod } = this.modManager;
				const typeA = mod?.inheritedTypes.get(searchType);
				const typeB = mod?.inheritedTypes.get(signature.parameters[i]);
				if (!mod || !typeA || !typeB) continue;
				if (!mod.areAliasTypes(typeA, typeB)) {
					res.push(
						localTypeMismatchDiagnosticFactory({
							range: parameterNode.type
								? parameterNode.type.selectionRange
								: parameterNode.selectionRange,
							actualName: searchType,
							expectedName: signature.parameters[i]
						})
					);
				}
			}
		}
	}

	//#endregion

	//#region CastToUnrelated
	// CastToUnrelatedType 31
	private verifyRelatedTypeCasts(rule: RuleNode, signatures: SignatureCollection, res: Diagnostic[]) {
		const signatureNodes = rule.getRuleSignatures();

		for (const signatureNode of signatureNodes) {
			for (const parameterNode of signatureNode.parameters) {
				if (parameterNode.content.kind === ASTNodeKind.NUMBER_NODE) {
					this.verifyRelatedNumberCasts(parameterNode, res);
				} else if (
					parameterNode.content.kind === ASTNodeKind.IDENTIFIER_NODE &&
					(parameterNode.content as IdentifierNode).value !== "_" &&
					(parameterNode.content as IdentifierNode).value.startsWith("_")
				) {
					this.verifyRelatedVariableCasts(rule, parameterNode, signatures, res);
				}
			}
		}
	}

	private verifyRelatedNumberCasts(parameterNode: ParameterNode, res: Diagnostic[]) {
		const { mod } = this.modManager;
		if (!mod || !parameterNode.type || !mod.inheritedTypes.has(parameterNode.type.value)) return;
		if (
			parameterNode.type.value !== "INTEGER" &&
			parameterNode.type.value !== "INTEGER64" &&
			parameterNode.type.value !== "REAL"
		) {
			res.push(
				castToUnrelatedTypeDiagnosticFactory({
					range: parameterNode.type.selectionRange,
					parameterName: (parameterNode.content as IdentifierNode).value,
					typeName: parameterNode.type.value
				})
			);
		}
	}

	private verifyRelatedVariableCasts(
		rule: RuleNode,
		parameterNode: ParameterNode,
		signatures: SignatureCollection,
		res: Diagnostic[]
	) {
		const { mod } = this.modManager;
		if (!mod || !parameterNode.type) return;
		const bindingInformation = getParameterBinding(rule, parameterNode.content as IdentifierNode, signatures);
		if (!bindingInformation) return;

		const typeKey = bindingInformation.signature.parameters[bindingInformation.bindingIndex];
		const type = mod.inheritedTypes.get(typeKey);
		const castType = mod.inheritedTypes.get(parameterNode.type.value);
		if (!type || !castType) return;

		if (!mod.areIntrinsicTypesCompatible(type, castType)) {
			res.push(
				castToUnrelatedTypeDiagnosticFactory({
					range: parameterNode.type.selectionRange,
					parameterName: (parameterNode.content as IdentifierNode).value,
					typeName: parameterNode.type.value
				})
			);
		}
	}

	// CastToUnrelatedGuidAlias 32
	private verifyRelatedGuidAliasCasts(rule: RuleNode, signatures: SignatureCollection, res: Diagnostic[]) {
		const signatureNodes = rule.getRuleSignatures();
		const { mod } = this.modManager;
		if (!mod) return;
		for (const signatureNode of signatureNodes) {
			const signature = signatures.get(signatureNode);
			if (!signature) continue;

			for (let i = 0; i < signature.parameters.length; i++) {
				const parameterNode = signatureNode.parameters[i];
				const parameterType = signature.parameters[i];
				if (
					!parameterNode.type ||
					parameterNode.content.kind !== ASTNodeKind.IDENTIFIER_NODE ||
					(parameterNode.content as IdentifierNode).value.startsWith("_")
				)
					continue;
				const typeA = mod.inheritedTypes.get(parameterNode.type.value);
				const typeB = mod.inheritedTypes.get(parameterType);
				if (!typeA || !typeB) continue;

				if (mod.isGuidToGuidCastUnrelated(typeA, typeB)) {
					res.push(
						castToUnrelatedGuidAliasDiagnostiFactory({
							range: parameterNode.type.selectionRange,
							parameterName: (parameterNode.content as IdentifierNode).value,
							typeName: parameterNode.type.value
						})
					);
				}
			}
		}
	}

	//#endregion
}
