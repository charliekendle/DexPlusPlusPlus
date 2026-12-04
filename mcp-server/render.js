// Dex sends values as tagged objects ({__t: "Vector3", x, y, z}). Rendering them
// back to Luau-ish text keeps tool output readable instead of JSON noise.

const n = (v) => (Number.isInteger(v) ? String(v) : Number(v.toFixed(4)).toString());

export function value(v) {
	if (v === null || v === undefined) return "nil";
	if (typeof v === "boolean" || typeof v === "number") return String(v);
	if (typeof v === "string") return JSON.stringify(v);

	if (Array.isArray(v)) return `{${v.map(value).join(", ")}}`;

	switch (v.__t) {
		case undefined:
			return `{${Object.entries(v)
				.map(([k, x]) => `${k} = ${value(x)}`)
				.join(", ")}}`;
		case "nil":
			return "nil";
		case "number":
			return v.special ?? String(v.value);
		case "Instance":
			return `#${v.handle} ${v.class}(${JSON.stringify(v.name)})`;
		case "EnumItem":
			return `${v.enum}.${v.name}`;
		case "Enum":
			return v.name;
		case "Vector2":
			return `Vector2(${n(v.x)}, ${n(v.y)})`;
		case "Vector3":
			return `Vector3(${n(v.x)}, ${n(v.y)}, ${n(v.z)})`;
		case "Vector2int16":
			return `Vector2int16(${v.x}, ${v.y})`;
		case "Vector3int16":
			return `Vector3int16(${v.x}, ${v.y}, ${v.z})`;
		case "CFrame":
			return `CFrame(pos ${n(v.position.x)}, ${n(v.position.y)}, ${n(v.position.z)})`;
		case "Color3":
			return `Color3(#${v.hex})`;
		case "BrickColor":
			return `BrickColor(${JSON.stringify(v.name)})`;
		case "UDim":
			return `UDim(${n(v.scale)}, ${v.offset})`;
		case "UDim2":
			return `UDim2(${n(v.x.scale)}, ${v.x.offset}, ${n(v.y.scale)}, ${v.y.offset})`;
		case "NumberRange":
			return `NumberRange(${n(v.min)}, ${n(v.max)})`;
		case "Rect":
			return `Rect(${n(v.min.x)}, ${n(v.min.y)}, ${n(v.max.x)}, ${n(v.max.y)})`;
		case "NumberSequence":
			return `NumberSequence(${v.keypoints.length} keypoints)`;
		case "ColorSequence":
			return `ColorSequence(${v.keypoints.length} keypoints)`;
		case "PhysicalProperties":
			return `PhysicalProperties(density ${n(v.density)}, friction ${n(v.friction)})`;
		case "function":
			return v.info;
		case "table":
			return v.truncated ? "{...}" : "{}";
		default:
			return v.str ?? `${v.__t}(?)`;
	}
}

export function instanceLine(inst, { indent = "" } = {}) {
	const bits = [`${indent}#${inst.handle} ${inst.class} ${JSON.stringify(inst.name)}`];
	if (inst.childCount) bits.push(`(${inst.childCount} children)`);
	if (inst.isScript) bits.push("[script]");
	if (inst.collapsed) bits.push("[collapsed]");
	return bits.join(" ");
}

export function instanceBlock(inst) {
	return [
		`handle:   #${inst.handle}`,
		`class:    ${inst.class}`,
		`name:     ${inst.name}`,
		`path:     ${inst.path ?? "(unresolvable)"}`,
		`children: ${inst.childCount}`,
		inst.isScript ? "decompilable: yes" : null,
	]
		.filter(Boolean)
		.join("\n");
}

export function tree(node, depth = 0) {
	const lines = [instanceLine(node, { indent: "  ".repeat(depth) })];
	for (const child of node.children ?? []) {
		lines.push(tree(child, depth + 1));
	}
	return lines.join("\n");
}

export function properties(result) {
	const lines = [instanceBlock(result.instance), "", "properties:"];

	const byCategory = new Map();
	for (const prop of result.properties) {
		const key = prop.category ?? "Other";
		if (!byCategory.has(key)) byCategory.set(key, []);
		byCategory.get(key).push(prop);
	}

	for (const [category, props] of [...byCategory].sort()) {
		lines.push(`  [${category}]`);
		for (const prop of props) {
			const flags = [
				prop.readOnly ? "read-only" : null,
				prop.hidden ? "hidden" : null,
			].filter(Boolean);
			const suffix = flags.length ? `  -- ${flags.join(", ")}` : "";

			if (prop.readable) {
				lines.push(`    ${prop.name} = ${value(prop.value)}${suffix}`);
			} else {
				lines.push(`    ${prop.name} = <unreadable: ${prop.error}>${suffix}`);
			}
		}
	}

	return lines.join("\n");
}
