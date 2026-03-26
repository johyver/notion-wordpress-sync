require("dotenv").config();
const express = require("express");
const { Client } = require("@notionhq/client");
const axios = require("axios");

const app = express();
app.use(express.json({ limit: "10mb" }));

const notion = new Client({
  auth: process.env.NOTION_TOKEN,
});

const PORT = process.env.PORT || 3000;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";

function createWpClient(baseUrl, username, password) {
  return axios.create({
    baseURL: `${String(baseUrl).replace(/\/$/, "")}/wp-json/wp/v2`,
    auth: {
      username,
      password,
    },
    headers: {
      "Content-Type": "application/json",
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });
}

function richTextToPlainText(richText = []) {
  return richText.map((t) => t.plain_text).join("");
}

function escapeHtml(text = "") {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getMimeTypeFromFileName(fileName = "") {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

function getFileNameFromUrl(url = "", fallback = "image.jpg") {
  try {
    const pathname = new URL(url).pathname;
    const parts = pathname.split("/");
    const fileName = parts[parts.length - 1];
    return fileName || fallback;
  } catch {
    return fallback;
  }
}

function getTitleFromPage(page) {
  return (
    page.properties["Blog Title Optimized"]?.title
      ?.map((t) => t.plain_text)
      .join("") || "(No title)"
  );
}

function getRichTextProperty(page, propertyName) {
  const prop = page.properties[propertyName];
  if (!prop) return "";

  if (prop.type === "rich_text") {
    return prop.rich_text?.map((t) => t.plain_text).join("") || "";
  }

  if (prop.type === "title") {
    return prop.title?.map((t) => t.plain_text).join("") || "";
  }

  if (prop.type === "url") {
    return prop.url || "";
  }

  return "";
}

function getMultiSelectNames(page, propertyName) {
  const prop = page.properties[propertyName];
  if (!prop || prop.type !== "multi_select") return [];
  return (prop.multi_select || []).map((item) => item.name).filter(Boolean);
}

function getSelectName(page, propertyName) {
  const prop = page.properties[propertyName];
  if (!prop || prop.type !== "select") return "";
  return prop.select?.name || "";
}

function mapOpenClosedToWpStatus(value, fallback = "closed") {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "open" ? "open" : fallback;
}

function normalizeTermName(name) {
  return String(name || "").trim().toLowerCase();
}

function buildFeaturedImageSignature({ fileName = "", altText = "", sourceKey = "" }) {
  return `${fileName}||${altText}||${sourceKey}`;
}

function buildInlineImageSignature({ fileName = "", sourceKey = "" }) {
  return `${fileName}||${sourceKey}`;
}

function getFeaturedImageSourceKey(imageFile) {
  if (!imageFile) return "";
  if (imageFile.name) return imageFile.name;

  if (imageFile.file?.url) {
    return getFileNameFromUrl(imageFile.file.url, "");
  }

  if (imageFile.external?.url) {
    return getFileNameFromUrl(imageFile.external.url, "");
  }

  return "";
}

function parseInlineImageCaption(rawCaption, fallbackAlt) {
  const text = String(rawCaption || "").trim();

  if (!text) {
    return {
      altText: fallbackAlt,
      visibleCaption: "",
    };
  }

  const bothMatch = text.match(/^ALT:\s*(.*?)\s*\|\|\s*CAPTION:\s*(.*)$/i);
  if (bothMatch) {
    return {
      altText: bothMatch[1].trim() || fallbackAlt,
      visibleCaption: bothMatch[2].trim(),
    };
  }

  const altOnlyMatch = text.match(/^ALT:\s*(.+)$/i);
  if (altOnlyMatch) {
    return {
      altText: altOnlyMatch[1].trim() || fallbackAlt,
      visibleCaption: "",
    };
  }

  return {
    altText: text,
    visibleCaption: text,
  };
}

async function uploadImageToWordPress(wp, { imageUrl, fileName, altText, title }) {
  const imageResponse = await axios.get(imageUrl, {
    responseType: "arraybuffer",
  });

  const uploadResponse = await wp.post("/media", imageResponse.data, {
    headers: {
      "Content-Type":
        imageResponse.headers["content-type"] ||
        getMimeTypeFromFileName(fileName),
      "Content-Disposition": `attachment; filename="${fileName}"`,
    },
  });

  const mediaId = uploadResponse.data.id;

  await wp.post(`/media/${mediaId}`, {
    alt_text: altText || "",
    title: title || fileName,
  });

  const mediaDetails = await wp.get(`/media/${mediaId}`, {
    params: { context: "edit" },
  });

  return {
    mediaId,
    sourceUrl: mediaDetails.data.source_url,
    altText: mediaDetails.data.alt_text || "",
  };
}

async function updateMediaAltAndTitle(wp, mediaId, altText, title) {
  const response = await wp.post(`/media/${mediaId}`, {
    alt_text: altText || "",
    title: title || "",
  });

  return response.data;
}

async function getMediaById(wp, mediaId) {
  try {
    const response = await wp.get(`/media/${mediaId}`, {
      params: { context: "edit" },
    });
    return response.data;
  } catch {
    return null;
  }
}

async function ensureFeaturedImage(
  wp,
  {
    featuredImageProp,
    featureImageAlt,
    title,
    existingWpFeaturedMediaId,
    existingFeaturedSignature,
  }
) {
  if (!featuredImageProp?.files?.length) {
    return {
      featuredMediaId: null,
      featuredSignature: "",
    };
  }

  const imageFile = featuredImageProp.files[0];
  const imageUrl = imageFile.file?.url || imageFile.external?.url || "";

  if (!imageUrl) {
    return {
      featuredMediaId: null,
      featuredSignature: "",
    };
  }

  const fileName =
    imageFile.name || getFileNameFromUrl(imageUrl, "featured-image.jpg");
  const sourceKey = getFeaturedImageSourceKey(imageFile);
  const newSignature = buildFeaturedImageSignature({
    fileName,
    altText: featureImageAlt,
    sourceKey,
  });

  if (
    existingWpFeaturedMediaId &&
    existingFeaturedSignature &&
    existingFeaturedSignature === newSignature
  ) {
    const existingMedia = await getMediaById(wp, existingWpFeaturedMediaId);

    if (existingMedia) {
      await updateMediaAltAndTitle(
        wp,
        existingWpFeaturedMediaId,
        featureImageAlt,
        title
      );
      console.log("Featured image reused. Media ID:", existingWpFeaturedMediaId);

      return {
        featuredMediaId: existingWpFeaturedMediaId,
        featuredSignature: newSignature,
      };
    }
  }

  const uploaded = await uploadImageToWordPress(wp, {
    imageUrl,
    fileName,
    altText: featureImageAlt,
    title,
  });

  console.log("Featured image uploaded. Media ID:", uploaded.mediaId);

  return {
    featuredMediaId: uploaded.mediaId,
    featuredSignature: newSignature,
  };
}

async function ensureInlineImage(wp, block, postTitle, existingInlineImageMap = {}) {
  let imageUrl = "";
  let fileName = "inline-image.jpg";

  if (block.image?.type === "file") {
    imageUrl = block.image.file?.url || "";
    fileName = getFileNameFromUrl(imageUrl, "inline-image.jpg");
  } else if (block.image?.type === "external") {
    imageUrl = block.image.external?.url || "";
    fileName = getFileNameFromUrl(imageUrl, "inline-image.jpg");
  }

  if (!imageUrl) {
    return {
      html: "",
      mapEntry: null,
    };
  }

  const blockId = block.id;
  const rawCaption = richTextToPlainText(block.image?.caption || []);
  const parsedCaption = parseInlineImageCaption(rawCaption, postTitle);
  const altText = parsedCaption.altText || postTitle;
  const visibleCaption = parsedCaption.visibleCaption || "";

  const sourceKey =
    block.image?.type === "file"
      ? getFileNameFromUrl(block.image.file?.url || "", fileName)
      : getFileNameFromUrl(block.image.external?.url || "", fileName);

  const signature = buildInlineImageSignature({
    fileName,
    sourceKey,
  });

  const existingEntry = existingInlineImageMap[blockId];
  let mediaId = null;
  let sourceUrl = "";

  if (
    existingEntry &&
    existingEntry.signature === signature &&
    existingEntry.mediaId
  ) {
    const existingMedia = await getMediaById(wp, existingEntry.mediaId);

    if (existingMedia?.source_url) {
      mediaId = existingEntry.mediaId;
      sourceUrl = existingMedia.source_url;

      const updatedMedia = await updateMediaAltAndTitle(
        wp,
        mediaId,
        altText,
        altText || fileName
      );

      console.log(
        `Inline image reused for block ${blockId}. Media ID: ${mediaId}. ALT now: ${updatedMedia.alt_text || "(empty)"}`
      );
    }
  }

  if (!mediaId) {
    const uploaded = await uploadImageToWordPress(wp, {
      imageUrl,
      fileName,
      altText,
      title: altText || fileName,
    });

    mediaId = uploaded.mediaId;
    sourceUrl = uploaded.sourceUrl;

    console.log(
      `Inline image uploaded for block ${blockId}. Media ID: ${mediaId}. ALT: ${uploaded.altText || altText || "(empty)"}`
    );
  }

  const escapedAlt = escapeHtml(altText);
  const escapedVisibleCaption = escapeHtml(visibleCaption);

  let html = `<figure><img src="${sourceUrl}" alt="${escapedAlt}" /></figure>`;
  if (visibleCaption) {
    html = `<figure><img src="${sourceUrl}" alt="${escapedAlt}" /><figcaption>${escapedVisibleCaption}</figcaption></figure>`;
  }

  return {
    html,
    mapEntry: {
      mediaId,
      signature,
      fileName,
      altText,
      rawCaption,
      visibleCaption,
    },
  };
}

async function blockToHtml(wp, block, postTitle, existingInlineImageMap, nextInlineImageMap) {
  switch (block.type) {
    case "paragraph":
      return `<p>${escapeHtml(richTextToPlainText(block.paragraph.rich_text))}</p>`;

    case "heading_1":
      return `<h1>${escapeHtml(richTextToPlainText(block.heading_1.rich_text))}</h1>`;

    case "heading_2":
      return `<h2>${escapeHtml(richTextToPlainText(block.heading_2.rich_text))}</h2>`;

    case "heading_3":
      return `<h3>${escapeHtml(richTextToPlainText(block.heading_3.rich_text))}</h3>`;

    case "heading_4":
      return `<h4>${escapeHtml(richTextToPlainText(block.heading_4.rich_text))}</h4>`;

    case "bulleted_list_item":
      return `<li>${escapeHtml(richTextToPlainText(block.bulleted_list_item.rich_text))}</li>`;

    case "numbered_list_item":
      return `<li>${escapeHtml(richTextToPlainText(block.numbered_list_item.rich_text))}</li>`;

    case "image": {
      const result = await ensureInlineImage(
        wp,
        block,
        postTitle,
        existingInlineImageMap
      );

      if (result.mapEntry) {
        nextInlineImageMap[block.id] = result.mapEntry;
      }

      return result.html;
    }

    default:
      return "";
  }
}

async function buildHtmlFromBlocks(wp, blocks, postTitle, existingInlineImageMap = {}) {
  let html = "";
  let inBulletedList = false;
  let inNumberedList = false;
  const nextInlineImageMap = {};

  for (const block of blocks) {
    if (block.type === "bulleted_list_item") {
      if (!inBulletedList) {
        if (inNumberedList) {
          html += "</ol>\n";
          inNumberedList = false;
        }
        html += "<ul>\n";
        inBulletedList = true;
      }
      html +=
        (await blockToHtml(
          wp,
          block,
          postTitle,
          existingInlineImageMap,
          nextInlineImageMap
        )) + "\n";
      continue;
    }

    if (block.type === "numbered_list_item") {
      if (!inNumberedList) {
        if (inBulletedList) {
          html += "</ul>\n";
          inBulletedList = false;
        }
        html += "<ol>\n";
        inNumberedList = true;
      }
      html +=
        (await blockToHtml(
          wp,
          block,
          postTitle,
          existingInlineImageMap,
          nextInlineImageMap
        )) + "\n";
      continue;
    }

    if (inBulletedList) {
      html += "</ul>\n";
      inBulletedList = false;
    }

    if (inNumberedList) {
      html += "</ol>\n";
      inNumberedList = false;
    }

    html +=
      (await blockToHtml(
        wp,
        block,
        postTitle,
        existingInlineImageMap,
        nextInlineImageMap
      )) + "\n";
  }

  if (inBulletedList) html += "</ul>\n";
  if (inNumberedList) html += "</ol>\n";

  return {
    html,
    inlineImageMap: nextInlineImageMap,
  };
}

async function getBlogPageById(pageId) {
  const page = await notion.pages.retrieve({ page_id: pageId });

  if (!page || page.object !== "page") {
    throw new Error("That page ID did not return a valid Notion page.");
  }

  return page;
}

async function getClientConfigFromBlogPage(blogPage) {
  const relationEntry = Object.entries(blogPage.properties).find(
    ([key, value]) =>
      value?.type === "relation" &&
      key.toLowerCase().includes("client")
  );

  if (!relationEntry) {
    const available = Object.entries(blogPage.properties)
      .map(([key, value]) => `${key} (${value.type})`)
      .join(", ");

    throw new Error(
      `No relation property containing "client" was found on this blog row. Available properties: ${available}`
    );
  }

  const [relationPropertyName, relationProperty] = relationEntry;
  const related = relationProperty.relation || [];

  if (!related.length) {
    throw new Error(
      `Relation property "${relationPropertyName}" exists but has no related client selected on this blog row.`
    );
  }

  const clientPageId = related[0].id;
  const clientPage = await notion.pages.retrieve({ page_id: clientPageId });

  const accountName =
    clientPage.properties["Account name"]?.title?.map((t) => t.plain_text).join("") ||
    clientPage.properties["Account name"]?.rich_text?.map((t) => t.plain_text).join("") ||
    "(No account name)";

  const wordpressUrl =
    getRichTextProperty(clientPage, "WordPress URL") ||
    clientPage.properties["WordPress URL"]?.url ||
    "";

  const wordpressUsername = getRichTextProperty(clientPage, "WordPress Username");
  const wordpressPassword = getRichTextProperty(clientPage, "WordPress Password");
  const defaultCategory = getRichTextProperty(clientPage, "Default Category");
  const defaultAuthor = getRichTextProperty(clientPage, "Default Author");

  if (!wordpressUrl || !wordpressUsername || !wordpressPassword) {
    throw new Error(
      `Client "${accountName}" is missing WordPress URL, WordPress Username, or WordPress Password in the Clients database.`
    );
  }

  return {
    clientPageId,
    accountName,
    wordpressUrl,
    wordpressUsername,
    wordpressPassword,
    defaultCategory,
    defaultAuthor,
  };
}

async function findCategoryIdByName(wp, categoryName) {
  if (!categoryName) return null;

  const response = await wp.get("/categories", {
    params: {
      search: categoryName,
      per_page: 100,
    },
  });

  const exact = response.data.find(
    (term) => normalizeTermName(term.name) === normalizeTermName(categoryName)
  );

  return exact ? exact.id : null;
}

async function ensureTagIdByName(wp, tagName) {
  if (!tagName) return null;

  const existing = await wp.get("/tags", {
    params: {
      search: tagName,
      per_page: 100,
    },
  });

  const exact = existing.data.find(
    (term) => normalizeTermName(term.name) === normalizeTermName(tagName)
  );

  if (exact) {
    return exact.id;
  }

  const created = await wp.post("/tags", {
    name: tagName,
  });

  return created.data.id;
}

async function resolveCategoryIds(wp, categoryNames) {
  const ids = [];

  for (const name of categoryNames) {
    const id = await findCategoryIdByName(wp, name);
    if (id) {
      ids.push(id);
    } else {
      console.log(`Category not found in WordPress, skipped: ${name}`);
    }
  }

  return ids;
}

async function resolveTagIds(wp, tagNames) {
  const ids = [];

  for (const name of tagNames) {
    const id = await ensureTagIdByName(wp, name);
    if (id) ids.push(id);
  }

  return ids;
}

async function getExistingPostMeta(wp, existingWpPostId) {
  if (!existingWpPostId) {
    return {
      notion_featured_image_signature: "",
      notion_inline_image_map: {},
    };
  }

  try {
    const response = await wp.get(`/posts/${existingWpPostId}`, {
      params: {
        context: "edit",
      },
    });

    return {
      notion_featured_image_signature:
        response.data?.meta?.notion_featured_image_signature || "",
      notion_inline_image_map:
        response.data?.meta?.notion_inline_image_map || {},
    };
  } catch {
    return {
      notion_featured_image_signature: "",
      notion_inline_image_map: {},
    };
  }
}

async function syncOnePage(pageIdArg) {
  const page = await getBlogPageById(pageIdArg);
  const clientConfig = await getClientConfigFromBlogPage(page);

  const wp = createWpClient(
    clientConfig.wordpressUrl,
    clientConfig.wordpressUsername,
    clientConfig.wordpressPassword
  );

  const pageId = page.id;
  const title = getTitleFromPage(page);
  const slug = getRichTextProperty(page, "URL Slug");
  const notionStatus = page.properties["Status"]?.status?.name || "";
  const existingWpPostId = page.properties["WP Post ID"]?.number ?? null;

  const seoTitle = getRichTextProperty(page, "SEO Title");
  const metaDescription = getRichTextProperty(page, "Meta Description");

  const featuredImageProp = page.properties["Featured Image"];
  const featureImageAlt = getRichTextProperty(page, "Feature Image ALT");
  const existingWpFeaturedMediaId =
    page.properties["WP Featured Media ID"]?.number ?? null;

  const categoryNames = getMultiSelectNames(page, "Categories");
  const tagNames = getMultiSelectNames(page, "Tags");

  if (!categoryNames.length && clientConfig.defaultCategory) {
    categoryNames.push(clientConfig.defaultCategory);
  }

  const commentsEnabledValue = getSelectName(page, "Comments Enabled");
  const pingbacksEnabledValue = getSelectName(page, "Pingbacks Enabled");

  const commentStatus = mapOpenClosedToWpStatus(
    commentsEnabledValue,
    "closed"
  );
  const pingStatus = mapOpenClosedToWpStatus(
    pingbacksEnabledValue,
    "closed"
  );

  const wpStatus = notionStatus === "Publish Now" ? "publish" : "draft";

  const existingMeta = await getExistingPostMeta(wp, existingWpPostId);

  const blocksResponse = await notion.blocks.children.list({
    block_id: pageId,
    page_size: 100,
  });

  const built = await buildHtmlFromBlocks(
    wp,
    blocksResponse.results,
    title,
    existingMeta.notion_inline_image_map || {}
  );

  const categoryIds = await resolveCategoryIds(wp, categoryNames);
  const tagIds = await resolveTagIds(wp, tagNames);

  const featuredResult = await ensureFeaturedImage(wp, {
    featuredImageProp,
    featureImageAlt,
    title,
    existingWpFeaturedMediaId,
    existingFeaturedSignature:
      existingMeta.notion_featured_image_signature || "",
  });

  const payload = {
    title,
    content: built.html,
    status: wpStatus,
    slug: slug || undefined,
    featured_media: featuredResult.featuredMediaId || 0,
    categories: categoryIds,
    tags: tagIds,
    comment_status: commentStatus,
    ping_status: pingStatus,
    meta: {
      notion_seo_title: seoTitle,
      notion_meta_description: metaDescription,
      notion_featured_image_signature: featuredResult.featuredSignature,
      notion_inline_image_map: built.inlineImageMap,
    },
  };

  let wpResponse;
  let action;

  if (existingWpPostId) {
    wpResponse = await wp.post(`/posts/${existingWpPostId}`, payload);
    action = "updated";
  } else {
    wpResponse = await wp.post("/posts", payload);
    action = "created";
  }

  await notion.pages.update({
    page_id: pageId,
    properties: {
      "WP Post ID": {
        number: wpResponse.data.id,
      },
      "Live Link": {
        url: wpResponse.data.link,
      },
      "WP Featured Media ID": {
        number: featuredResult.featuredMediaId || null,
      },
    },
  });

  return {
    action,
    client: clientConfig.accountName,
    site: clientConfig.wordpressUrl,
    notionPageId: pageId,
    title,
    slug: wpResponse.data.slug,
    categories: categoryNames,
    tags: tagNames,
    comments: commentStatus,
    pingbacks: pingStatus,
    seoTitle,
    metaDescription,
    notionStatus,
    wpStatus: wpResponse.data.status,
    wpPostId: wpResponse.data.id,
    wpLink: wpResponse.data.link,
    wpFeaturedMediaId: featuredResult.featuredMediaId || null,
    inlineImagesTracked: Object.keys(built.inlineImageMap).length,
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/sync-post", async (req, res) => {
  try {
    const headerSecret = req.headers["x-webhook-secret"] || "";

    if (WEBHOOK_SECRET && headerSecret !== WEBHOOK_SECRET) {
      return res.status(401).json({
        ok: false,
        error: "Unauthorized webhook secret",
      });
    }

    const pageId = req.body?.pageId || req.body?.page_id || "";

    if (!pageId) {
      return res.status(400).json({
        ok: false,
        error: "Missing pageId in request body",
      });
    }

    const result = await syncOnePage(pageId);

    res.json({
      ok: true,
      result,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error:
        error.response?.data ||
        error.body ||
        error.message ||
        String(error),
    });
  }
});

app.listen(PORT, () => {
  console.log(`Webhook server listening on http://localhost:${PORT}`);
});