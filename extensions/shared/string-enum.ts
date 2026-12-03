import { StringEnum } from "@earendil-works/pi-ai";
import { type TUnsafe, Type } from "typebox";

/**
 * Builds Pi's provider-portable `{ type: "string", enum }` schema for tool parameters.
 *
 * Since Pi 1.8, `StringEnum` returns a `pi-schema` type that TypeBox's `Static`
 * cannot infer, while `registerTool` infers parameters through TypeBox.
 * Wrapping the schema in `Type.Unsafe` keeps the JSON unchanged and restores the
 * literal union type.
 */
export function stringEnum<const T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>(StringEnum(values, options));
}
