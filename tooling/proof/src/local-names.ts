/** One or more DNS labels, then `.localhost`. Bare `localhost`, lookalikes and other zones are not. */
const LOCAL_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+localhost$/;

/** True only for a name the local rehearsal serves: it ends in `.localhost`, label by label. */
export function isLocalName(name: string): boolean {
  return LOCAL_NAME.test(name);
}
