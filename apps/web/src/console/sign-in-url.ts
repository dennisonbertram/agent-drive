/** Sign-in URL that returns to the given page (path and query) afterwards. */
export const signInUrl = (pathname: string, search = '') =>
  `/sign-in?redirect_url=${encodeURIComponent(`${pathname}${search}`)}`;
