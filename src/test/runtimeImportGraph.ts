/**
 * The import scanner of the test trees. The runtime reading (runtimeImports) serves the bun-tree purity guard
 * (stackDrift.test.ts) and the pre-commit test selection (scripts/dev/changedBunTests.ts): both answer "which files
 * does this suite load", so one scanner keeps their answers identical, and type-only forms are no edge there because
 * tsc and bun alike erase them. The full reading (namedModules) serves the features-root bridge guard
 * (featureImportBan.test.ts), where a type reached across the boundary is a crossing too. A relative specifier no
 * candidate file matches throws, since a pruned subtree hides edges while every guard stays green.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";

export interface RuntimeImports {
	/** Every runtime specifier as written, packages included. */
	readonly specs: readonly string[];
	/** The module loads something by a specifier the scanner cannot read, so its edges are incomplete. */
	readonly opaque: boolean;
}

export function runtimeImports(fileName: string, source: string): RuntimeImports {
	return scanSpecifiers(fileName, source, false);
}

/** Every literal module specifier a file names, type-only forms, inline import types and module augmentations included. */
export function namedModules(fileName: string, source: string): readonly string[] {
	return scanSpecifiers(fileName, source, true).specs;
}

/** One walk, two readings: with `typeOnly` the erased forms count too, without it only what runs. */
function scanSpecifiers(fileName: string, source: string, typeOnly: boolean): RuntimeImports {
	const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
	const specs: string[] = [];
	let opaque = false;
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node)) {
			if ((typeOnly || !importClauseIsTypeOnly(node.importClause)) && ts.isStringLiteral(node.moduleSpecifier)) {
				specs.push(node.moduleSpecifier.text);
			}
		} else if (ts.isExportDeclaration(node)) {
			const namedTypeOnly =
				node.exportClause !== undefined &&
				ts.isNamedExports(node.exportClause) &&
				node.exportClause.elements.length > 0 &&
				node.exportClause.elements.every((element) => element.isTypeOnly);
			if ((typeOnly || (!node.isTypeOnly && !namedTypeOnly)) && node.moduleSpecifier !== undefined) {
				if (ts.isStringLiteral(node.moduleSpecifier)) {
					specs.push(node.moduleSpecifier.text);
				}
			}
		} else if (ts.isImportEqualsDeclaration(node)) {
			if (
				(typeOnly || !node.isTypeOnly) &&
				ts.isExternalModuleReference(node.moduleReference) &&
				ts.isStringLiteral(node.moduleReference.expression)
			) {
				specs.push(node.moduleReference.expression.text);
			}
		} else if (ts.isImportTypeNode(node)) {
			// The type-position import("..."): erased at runtime, a crossing in the full reading.
			if (typeOnly && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
				specs.push(node.argument.literal.text);
			}
		} else if (ts.isModuleDeclaration(node)) {
			// A module augmentation, declare module "...": types only, a crossing in the full reading.
			if (typeOnly && ts.isStringLiteral(node.name)) {
				specs.push(node.name.text);
			}
		} else if (ts.isCallExpression(node)) {
			// Dynamic import()/require() in value position; a parenthesized literal is still a literal.
			const callee = node.expression;
			const isImportCall = callee.kind === ts.SyntaxKind.ImportKeyword;
			const isRequireCall = ts.isIdentifier(callee) && callee.text === "require";
			const argument = node.arguments[0] === undefined ? undefined : unwrapParentheses(node.arguments[0]);
			if (isImportCall || isRequireCall) {
				if (argument !== undefined && ts.isStringLiteralLike(argument)) {
					specs.push(argument.text);
				} else {
					opaque = true;
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return { specs, opaque };
}

/** The public API has no skipParentheses, so the literal inside (('...')) is reached by hand. */
function unwrapParentheses(expression: ts.Expression): ts.Expression {
	let current = expression;
	while (ts.isParenthesizedExpression(current)) {
		current = current.expression;
	}
	return current;
}

function importClauseIsTypeOnly(clause: ts.ImportClause | undefined): boolean {
	if (clause === undefined) {
		return false;
	}
	if (clause.isTypeOnly) {
		return true;
	}
	return (
		clause.name === undefined &&
		clause.namedBindings !== undefined &&
		ts.isNamedImports(clause.namedBindings) &&
		clause.namedBindings.elements.length > 0 &&
		clause.namedBindings.elements.every((element) => element.isTypeOnly)
	);
}

function resolveRelative(fromFile: string, spec: string): string {
	const base = path.resolve(path.dirname(fromFile), spec);
	for (const candidate of [
		base,
		`${base}.ts`,
		`${base}.tsx`,
		path.join(base, "index.ts"),
		path.join(base, "index.tsx"),
	]) {
		if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
			return candidate;
		}
	}
	throw new Error(
		`${fromFile} imports "${spec}", which resolves to no file this scanner knows; teach resolveRelative the new shape`
	);
}

export interface ModuleEdges extends RuntimeImports {
	/** The relative specifiers, resolved to absolute files. */
	readonly imports: readonly string[];
}

/**
 * Parses each file once for every walk that starts from it. The entries of one tree overlap on src/shared and
 * src/provider almost completely, so a parse per visit redid the same files for every entry and overran the purity
 * guard's budget on a loaded runner.
 */
export class RuntimeImportGraph {
	private readonly edges = new Map<string, ModuleEdges>();

	edgesOf(file: string): ModuleEdges {
		let edges = this.edges.get(file);
		if (edges === undefined) {
			const scanned = runtimeImports(file, fs.readFileSync(file, "utf8"));
			edges = {
				...scanned,
				imports: scanned.specs.filter((spec) => spec.startsWith(".")).map((spec) => resolveRelative(file, spec)),
			};
			this.edges.set(file, edges);
		}
		return edges;
	}

	/** Every file `entryFile` loads at runtime, itself first, in breadth-first order. */
	closureOf(entryFile: string): Set<string> {
		const seen = new Set<string>([entryFile]);
		const queue = [entryFile];
		for (let index = 0; index < queue.length; index++) {
			for (const next of this.edgesOf(queue[index] as string).imports) {
				if (!seen.has(next)) {
					seen.add(next);
					queue.push(next);
				}
			}
		}
		return seen;
	}
}

/**
 * The file names `bun test` runs, per its discovery rules. The one definition: a second spelling would let a suite
 * bun runs go unselected by the pre-commit hook or unaudited by the spawn-deadline walk.
 */
export const BUN_TEST_FILE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Absolute paths of every test file under `root`, skipping the listed absolute directories. */
export function testFilesUnder(root: string, skipDirs: readonly string[] = []): string[] {
	const found: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!skipDirs.includes(full)) {
					walk(full);
				}
			} else if (BUN_TEST_FILE.test(entry.name)) {
				found.push(full);
			}
		}
	};
	walk(root);
	return found;
}
