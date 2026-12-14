// Mark this new window only while the reader is positioning it.
if (/^#[0-9a-f]{32}$/.test(location.hash)) document.title = 'Reader Chat ' + location.hash.slice(1);
