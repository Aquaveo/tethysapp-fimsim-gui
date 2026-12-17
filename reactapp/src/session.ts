// reactapp/src/session.ts
// Who is signed in, and where to sign out — both injected by the Django
// template onto #root (index.html), as in FIMeval (FE56/FE57), so they are
// known on first paint and Tethys's logout path is not hard-coded here.

function rootData(): DOMStringMap | undefined {
  return document.getElementById('root')?.dataset;
}

/** The signed-in user's name, or '' when the page doesn't say. */
export function signedInUsername(): string {
  return rootData()?.username ?? '';
}

/** Tethys's logout route: a plain GET that ends the Django session, then
 *  redirects to the sign-in page (or the portal home in multiple-app mode).
 *  '' when the page doesn't say. */
export function logoutUrl(): string {
  return rootData()?.logoutUrl ?? '';
}
