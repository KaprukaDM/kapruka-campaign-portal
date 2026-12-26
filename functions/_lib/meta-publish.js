// Publishes one post to Facebook and Instagram through the Graph API.
// Media must be a public URL (Drive "anyone with the link"), which Meta fetches.

const GRAPH = 'https://graph.facebook.com/v21.0';

async function graph(path, token, params, method = 'POST') {
  const body = new URLSearchParams({ ...params, access_token: token });
  const res = method === 'GET'
    ? await fetch(`${GRAPH}/${path}?${body}`)
    : await fetch(`${GRAPH}/${path}`, { method, body });
  const out = await res.json();
  if (!res.ok || out.error) throw new Error(out.error?.message || `Meta request failed (${res.status})`);
  return out;
}

export const directUrl = url => {
  const m = String(url).match(/drive\.google\.com\/.*?(?:\/file\/d\/|[?&]id=)([\w-]+)/);
  return m ? `https://drive.google.com/uc?export=download&id=${m[1]}` : url.trim();
};

async function waitForContainer(id, token, sleep) {
  for (let i = 0; i < 40; i++) {
    const s = await graph(id, token, { fields: 'status_code' }, 'GET');
    if (s.status_code === 'FINISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error('Instagram could not process the media');
    await sleep(5000);
  }
  throw new Error('Instagram was still processing the media after 200 seconds');
}

export async function publishInstagram({ page, urls, isVideo, caption, sleep }) {
  const account = page.instagramId;
  let container;
  if (urls.length > 1) {
    const children = [];
    for (const url of urls.slice(0, 10)) {
      children.push((await graph(`${account}/media`, page.token, { image_url: url, is_carousel_item: 'true' })).id);
    }
    container = await graph(`${account}/media`, page.token, { media_type: 'CAROUSEL', children: children.join(','), caption });
  } else {
    container = await graph(`${account}/media`, page.token, isVideo
      ? { media_type: 'REELS', video_url: urls[0], share_to_feed: 'true', caption }
      : { image_url: urls[0], caption });
  }
  await waitForContainer(container.id, page.token, sleep);
  return (await graph(`${account}/media_publish`, page.token, { creation_id: container.id })).id;
}

export async function publishFacebook({ page, urls, isVideo, caption }) {
  if (isVideo) return (await graph(`${page.pageId}/videos`, page.token, { file_url: urls[0], description: caption })).id;
  const params = { message: caption };
  for (const [i, url] of urls.entries()) {
    const photo = await graph(`${page.pageId}/photos`, page.token, { url, published: 'false' });
    params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: photo.id });
  }
  return (await graph(`${page.pageId}/feed`, page.token, params)).id;
}
