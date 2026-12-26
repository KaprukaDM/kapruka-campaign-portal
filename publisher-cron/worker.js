// Cloudflare Worker whose only job is to ask the portal to publish due posts.
export default {
  async scheduled(event, env) {
    const res = await fetch(env.PORTAL_URL + '/api/publish-due', {
      method: 'POST',
      headers: { 'x-publish-key': env.PUBLISH_KEY },
    });
    console.log(res.status, await res.text());
  },
};
