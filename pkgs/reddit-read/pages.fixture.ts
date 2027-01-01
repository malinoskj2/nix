interface PostFixture {
  readonly id: string;
  readonly title?: string;
  readonly comments?: number;
  readonly body?: string;
  readonly extra?: string;
}

export function post({ id, title = `Post ${id}`, comments = 2, body = "", extra = "" }: PostFixture): string {
  const permalink = `/r/widgets/comments/${id}/slug/`;
  const text =
    body === ""
      ? ""
      : `<shreddit-post-text-body slot="text-body" post-id="t3_${id}"><div class="x"><div id="t3_${id}-post-rtjson-content" class="md">${body}</div></div></shreddit-post-text-body>`;
  return `<shreddit-post class="block [&amp;:not(:defined)]:pb-2xl" permalink="${permalink}" content-href="https://www.reddit.com${permalink}" comment-count="${comments}" created-timestamp="2026-12-31T07:56:28.731000+0000" id="t3_${id}" post-title="${title}" post-type="text" score="17" author="alice" ${extra} subreddit-name="widgets">${text}</shreddit-post>`;
}

export const ad = `<shreddit-ad-post class="promotedlink block" id="t3_ad1" post-title="Buy now" author="brand" permalink="/user/brand/comments/ad1/"></shreddit-ad-post>
<shreddit-post class="promotedlink" id="t3_ad2" post-title="Buy more" author="brand" permalink="/user/brand/comments/ad2/" score="0"></shreddit-post>`;

export function listing(posts: readonly string[], after: string | null): string {
  const more =
    after === null
      ? ""
      : `<faceplate-partial src="/svc/shreddit/community-more-posts/hot/?after=${after}&amp;t=DAY&amp;name=widgets" loading="lazy"></faceplate-partial>`;
  return `<shreddit-app><script>"<shreddit-post id='t3_script'>"</script><shreddit-subreddit-header name="widgets"></shreddit-subreddit-header>
<faceplate-partial src="/svc/shreddit/hamburger-menu" loading="programmatic"></faceplate-partial>${posts.join("\n")}${more}</shreddit-app>`;
}

export function comment(id: string, parent: string | null, body: string, children = ""): string {
  const parentId = parent === null ? "" : `parentId="t1_${parent}"`;
  return `<shreddit-comment created="2026-12-31T08:14:10.116000+0000" author="bob" thingId="t1_${id}" depth="0" ${parentId} permalink="/r/widgets/comments/aaa111/comment/${id}/" score="4" ariaLabel="Comment from bob">
<div class="md" id="t1_${id}-comment-rtjson-content" slot="comment"><div id="t1_${id}-post-rtjson-content"><p>${body}</p></div></div>
<button>Reply</button>${children}</shreddit-comment>`;
}

export function moreComments(query: string, cursor: string): string {
  return `<faceplate-partial loading="action" src="/svc/shreddit/more-comments/widgets/t3_aaa111?${query}" method="post">
<input type="hidden" name="cursor" value="${cursor}"><button>more replies</button></faceplate-partial>`;
}

export function thread(postHtml: string, comments: string): string {
  return `<shreddit-app>${postHtml}<shreddit-comment-tree id="comment-tree">${comments}</shreddit-comment-tree></shreddit-app>`;
}

export function refused(reason: string): string {
  return `<shreddit-app><h1 id="shreddit-forbidden-title" class="text">\n ${reason}\n </h1></shreddit-app>`;
}
