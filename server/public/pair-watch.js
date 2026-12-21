// A page left open on a device that is no longer (or not yet) paired would otherwise just stop updating.
// Reload it, so the pairing screen appears.
(() => {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const response = await realFetch(...args);
    if (response.status === 401 && response.headers.get('X-Matrix-Pair') === 'required') window.location.reload();
    return response;
  };
})();
