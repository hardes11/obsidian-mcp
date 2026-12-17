import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	createPathScope,
	intersectPathScopes,
	parseScopeFromHeaders,
	UNRESTRICTED_SCOPE,
} from "../src/shared/path-scope";

describe("PathScope security invariants", () => {
	it("collapses interior /./ segments so denyPrefixes cannot be bypassed", () => {
		const scope = createPathScope({ denyPrefixes: ["Private/Secrets"] });
		assert.equal(scope.isPathAllowed("Public/note.md"), true);
		assert.equal(scope.isPathAllowed("Private/Secrets/key.md"), false);
		assert.equal(scope.isPathAllowed("Private/./Secrets/key.md"), false);
		assert.equal(scope.isPathAllowed("/./Private/./Secrets//key.md"), false);
		assert.equal(scope.isDirBrowsable("Private/./Secrets"), false);
	});

	it("rejects traversal even on isDirBrowsable", () => {
		const scope = createPathScope({ allowPrefixes: ["Projects"] });
		assert.equal(scope.isDirBrowsable(".."), false);
		assert.equal(scope.isDirBrowsable("Projects/../Private"), false);
		assert.equal(scope.isDirBrowsable("Projects"), true);
	});

	it("allows literal ~ inside normal note names while blocking ~/ paths", () => {
		const scope = createPathScope({ allowPrefixes: ["Notes"] });
		assert.equal(scope.isPathAllowed("Notes/Approx ~10x.md"), true);
		assert.equal(scope.isPathAllowed("Notes/~Drafts.md"), true);
		assert.equal(scope.isPathAllowed("~/.ssh/id_rsa"), false);
	});

	it("auto-disables query_dataview when any path rule is active", () => {
		const pathScoped = createPathScope({ allowPrefixes: ["Public"] });
		assert.equal(pathScoped.isRestricted, true);
		assert.equal(pathScoped.isToolAllowed("query_dataview"), false);
		assert.equal(pathScoped.isToolAllowed("vault_read"), true);

		const toolOnly = createPathScope({ disableTools: ["vault_delete"] });
		assert.equal(toolOnly.isToolAllowed("query_dataview"), true);
		assert.equal(toolOnly.isToolAllowed("vault_delete"), false);
	});

	it("ignores unknown headers and intersects scopes without widening", () => {
		const bogus = parseScopeFromHeaders({ "x-obsidian-mcp-scope": "bypass" });
		assert.equal(bogus.isRestricted, false);

		const s1 = createPathScope({
			allowPrefixes: ["Projects"],
			denySegments: ["Secret"],
		});
		const s2 = createPathScope({
			allowPrefixes: ["Projects/Alpha", "Other"],
			disableTools: ["vault_delete"],
		});

		const intersected = intersectPathScopes(s1, s2);
		assert.equal(intersected.isPathAllowed("Projects/Alpha/plan.md"), true);
		assert.equal(intersected.isPathAllowed("Projects/Beta/plan.md"), false);
		assert.equal(intersected.isPathAllowed("Other/note.md"), false);
		assert.equal(intersected.isPathAllowed("Projects/Alpha/Secret/key.md"), false);
		assert.equal(intersected.isToolAllowed("vault_delete"), false);
		assert.equal(intersectPathScopes(s1, UNRESTRICTED_SCOPE), s1);
	});
});
