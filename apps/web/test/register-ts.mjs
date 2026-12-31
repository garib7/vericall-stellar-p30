import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") {
    return await nextResolve("next/server.js", context);
  }
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (specifier.startsWith(".") && !/\\.[a-z0-9]+$/i.test(specifier)) {
      return await nextResolve(specifier + ".ts", context);
    }
    throw err;
  }
}
`)
);
