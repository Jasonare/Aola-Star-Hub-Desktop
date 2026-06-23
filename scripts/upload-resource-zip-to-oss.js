const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_CONFIG = path.join(ROOT, "object-storage.config.json");
const DEFAULT_FILE = path.join(ROOT, "resource.zip");
const DEFAULT_RESOURCE_CONFIG = path.join(ROOT, "resource-bootstrap.config.json");
const OSS_SUBRESOURCES = new Set([
  "acl",
  "append",
  "bucketInfo",
  "cname",
  "comp",
  "cors",
  "delete",
  "lifecycle",
  "location",
  "logging",
  "mime",
  "objectInfo",
  "partData",
  "partInfo",
  "partNumber",
  "policy",
  "position",
  "referer",
  "replication",
  "replicationLocation",
  "replicationProgress",
  "requestPayment",
  "response-cache-control",
  "response-content-disposition",
  "response-content-encoding",
  "response-content-language",
  "response-content-type",
  "response-expires",
  "security-token",
  "symlink",
  "tagging",
  "torrent",
  "uploadId",
  "uploads",
  "versionId",
  "versioning",
  "versions",
  "website"
]);

const usage = () => {
  console.log([
    "Usage:",
    "  node scripts/upload-resource-zip-to-oss.js [options]",
    "",
    "Options:",
    "  --file <file>              Local zip file. Default: resource.zip",
    "  --config <file>            OSS config JSON. Default: object-storage.config.json",
    "  --key <path>               Remote object key. Default: <remotePrefix>/resource.zip",
    "  --part-size-mb <n>         Multipart chunk size. Default: 64",
    "  --concurrency <n>          Parallel part uploads. Default: 4",
    "  --checkpoint <file>        Checkpoint JSON. Default: <file>.oss-multipart-checkpoint.json",
    "  --fresh                    Ignore existing checkpoint and start a new multipart upload.",
    "  --update-resource-config   Write uploaded URL into resource-bootstrap.config.json.",
    "  --resource-config <file>   Resource config file to update. Default: resource-bootstrap.config.json",
    "  --help                    Show this message."
  ].join("\n"));
};

const parseArgs = (argv) => {
  const args = {
    file: DEFAULT_FILE,
    config: DEFAULT_CONFIG,
    partSizeMb: 64,
    concurrency: 4,
    resourceConfig: DEFAULT_RESOURCE_CONFIG,
    fresh: false,
    updateResourceConfig: false
  };
  for (let i = 2; i < argv.length; i += 1) {
    const name = argv[i];
    if (name === "--help" || name === "-h") {
      args.help = true;
    } else if (name === "--fresh") {
      args.fresh = true;
    } else if (name === "--update-resource-config") {
      args.updateResourceConfig = true;
    } else if (name.startsWith("--")) {
      const rawKey = name.slice(2);
      const key = rawKey.replace(/-([a-z])/g, (_match, ch) => ch.toUpperCase());
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${name}`);
      }
      args[key] = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${name}`);
    }
  }
  args.file = path.resolve(ROOT, args.file);
  args.config = path.resolve(ROOT, args.config);
  args.resourceConfig = path.resolve(ROOT, args.resourceConfig);
  args.partSizeMb = Math.max(5, Number(args.partSizeMb) || 64);
  args.concurrency = Math.max(1, Math.min(16, Number(args.concurrency) || 4));
  args.partSize = Math.floor(args.partSizeMb * 1024 * 1024);
  args.checkpoint = path.resolve(ROOT, args.checkpoint || `${args.file}.oss-multipart-checkpoint.json`);
  return args;
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

const writeJsonAtomic = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempFile = `${file}.tmp`;
  fs.writeFileSync(tempFile, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tempFile, file);
};

const trimSlashes = (value) => String(value || "").replace(/^\/+|\/+$/g, "");

const normalizePrefix = (value) => {
  const prefix = trimSlashes(value);
  return prefix ? `${prefix}/` : "";
};

const encodeKey = (key) => key
  .split("/")
  .map((part) => encodeURIComponent(part))
  .join("/");

const buildObjectUrl = (config, key, query = {}) => {
  const endpoint = new URL(config.endpoint);
  endpoint.hostname = `${config.bucket}.${endpoint.hostname}`;
  endpoint.pathname = `/${encodeKey(key)}`;
  Object.entries(query).forEach(([name, value]) => {
    if (value === undefined || value === null) return;
    endpoint.searchParams.set(name, String(value));
  });
  return endpoint;
};

const publicObjectUrl = (config, key) => {
  const baseUrl = String(config.publicBaseUrl || "").replace(/\/+$/g, "");
  if (baseUrl) return `${baseUrl}/${encodeKey(key)}`;
  return buildObjectUrl(config, key).href;
};

const canonicalizedResource = (config, key, url) => {
  const parts = [`/${config.bucket}/${key}`];
  const subresources = [];
  for (const [name, value] of url.searchParams.entries()) {
    if (!OSS_SUBRESOURCES.has(name)) continue;
    subresources.push(value === "" ? name : `${name}=${value}`);
  }
  subresources.sort();
  if (subresources.length) parts.push(`?${subresources.join("&")}`);
  return parts.join("");
};

const signRequest = ({ config, method, url, key, body = null, contentType = "", extraHeaders = {} }) => {
  const date = new Date().toUTCString();
  const contentMd5 = body ? crypto.createHash("md5").update(body).digest("base64") : "";
  const headers = {
    date,
    host: url.host,
    ...extraHeaders
  };
  if (contentType) headers["content-type"] = contentType;
  if (contentMd5) headers["content-md5"] = contentMd5;

  const ossHeaders = Object.entries(headers)
    .filter(([name]) => name.toLowerCase().startsWith("x-oss-"))
    .map(([name, value]) => `${name.toLowerCase()}:${String(value).trim()}`)
    .sort()
    .join("\n");
  const resource = canonicalizedResource(config, key, url);
  const stringToSign = [
    method,
    contentMd5,
    contentType,
    date,
    ossHeaders ? `${ossHeaders}\n${resource}` : resource
  ].join("\n");
  const signature = crypto
    .createHmac("sha1", config.accessKeySecret)
    .update(stringToSign)
    .digest("base64");
  headers.authorization = `OSS ${config.accessKeyId}:${signature}`;
  return headers;
};

const requestBuffer = (url, { method, headers, body = null }) => new Promise((resolve, reject) => {
  const client = url.protocol === "http:" ? http : https;
  const req = client.request(url, { method, headers }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => {
      const responseBody = Buffer.concat(chunks);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        resolve({ statusCode: res.statusCode, headers: res.headers, body: responseBody });
        return;
      }
      const text = responseBody.toString("utf8");
      const endpointMatch = text.match(/<Endpoint>([^<]+)<\/Endpoint>/);
      const hint = endpointMatch
        ? `\nHint: this bucket belongs to ${endpointMatch[1]}. Set config.endpoint to https://${endpointMatch[1]}.`
        : "";
      reject(new Error(`${method} ${url.href} failed with ${res.statusCode}: ${text.slice(0, 800)}${hint}`));
    });
  });
  req.on("error", reject);
  if (body) req.end(body);
  else req.end();
});

const requestSigned = ({ config, method, key, query, body = null, contentType = "", extraHeaders = {} }) => {
  const url = buildObjectUrl(config, key, query);
  const headers = signRequest({ config, method, url, key, body, contentType, extraHeaders });
  if (body) headers["content-length"] = String(body.length);
  return requestBuffer(url, { method, headers, body });
};

const parseXmlValue = (xml, tag) => {
  const match = String(xml).match(new RegExp(`<${tag}>([^<]+)<\\/${tag}>`));
  return match ? match[1] : "";
};

const assertConfig = (config) => {
  const required = ["provider", "endpoint", "bucket", "accessKeyId", "accessKeySecret"];
  const missing = required.filter((key) => !config[key]);
  if (missing.length) throw new Error(`OSS config is incomplete: ${missing.join(", ")}`);
  if (config.provider !== "aliyun-oss") {
    throw new Error(`Unsupported provider: ${config.provider}. Current script supports aliyun-oss.`);
  }
};

const getFileFingerprint = (file, stat) => ({
  path: path.resolve(file),
  size: stat.size,
  mtimeMs: Math.floor(stat.mtimeMs)
});

const loadCheckpoint = (file, expected) => {
  if (!fs.existsSync(file)) return null;
  const checkpoint = readJson(file);
  const sameFile = checkpoint.file
    && checkpoint.file.path === expected.path
    && checkpoint.file.size === expected.size
    && checkpoint.file.mtimeMs === expected.mtimeMs;
  return sameFile && checkpoint.uploadId ? checkpoint : null;
};

const saveCheckpoint = (checkpointFile, checkpoint) => writeJsonAtomic(checkpointFile, checkpoint);

const initMultipartUpload = async (config, key) => {
  const response = await requestSigned({
    config,
    method: "POST",
    key,
    query: { uploads: "" },
    contentType: "application/zip"
  });
  const xml = response.body.toString("utf8");
  const uploadId = parseXmlValue(xml, "UploadId");
  if (!uploadId) throw new Error(`OSS did not return UploadId: ${xml.slice(0, 500)}`);
  return uploadId;
};

const readPart = (fileHandle, start, size) => {
  const buffer = Buffer.allocUnsafe(size);
  return fileHandle.read(buffer, 0, size, start).then(({ bytesRead }) => (
    bytesRead === size ? buffer : buffer.subarray(0, bytesRead)
  ));
};

const uploadPart = async ({ config, key, uploadId, fileHandle, part }) => {
  const body = await readPart(fileHandle, part.start, part.size);
  const response = await requestSigned({
    config,
    method: "PUT",
    key,
    query: {
      partNumber: part.partNumber,
      uploadId
    },
    body,
    contentType: "application/zip"
  });
  const etag = String(response.headers.etag || "").replace(/^"|"$/g, "");
  if (!etag) throw new Error(`OSS did not return ETag for part ${part.partNumber}.`);
  return { partNumber: part.partNumber, etag, size: body.length };
};

const completeMultipartUpload = async ({ config, key, uploadId, parts }) => {
  const xml = [
    "<CompleteMultipartUpload>",
    ...parts
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${part.etag}</ETag></Part>`),
    "</CompleteMultipartUpload>"
  ].join("");
  await requestSigned({
    config,
    method: "POST",
    key,
    query: { uploadId },
    body: Buffer.from(xml, "utf8"),
    contentType: "application/xml"
  });
};

const buildParts = (fileSize, partSize) => {
  const parts = [];
  for (let start = 0, partNumber = 1; start < fileSize; start += partSize, partNumber += 1) {
    parts.push({
      partNumber,
      start,
      size: Math.min(partSize, fileSize - start)
    });
  }
  if (parts.length > 10000) {
    throw new Error(`Too many parts (${parts.length}). Increase --part-size-mb so it stays below 10000.`);
  }
  return parts;
};

const formatBytes = (bytes) => {
  const value = Math.max(0, Number(bytes) || 0);
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
};

const runQueue = async (items, concurrency, worker) => {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index], index);
    }
  });
  await Promise.all(workers);
};

const updateResourceConfig = (file, url) => {
  const config = fs.existsSync(file) ? readJson(file) : {};
  config.resourceZipUrl = url;
  writeJsonAtomic(file, config);
};

const main = async () => {
  const args = parseArgs(process.argv);
  if (args.help) {
    usage();
    return;
  }
  if (!fs.existsSync(args.config)) {
    throw new Error(`Config file does not exist: ${args.config}. Copy object-storage.config.example.json first.`);
  }
  if (!fs.existsSync(args.file) || !fs.statSync(args.file).isFile()) {
    throw new Error(`Upload file does not exist: ${args.file}`);
  }

  const config = readJson(args.config);
  assertConfig(config);
  const stat = fs.statSync(args.file);
  const key = args.key || `${normalizePrefix(config.remotePrefix)}resource.zip`;
  const fingerprint = getFileFingerprint(args.file, stat);
  const allParts = buildParts(stat.size, args.partSize);
  let checkpoint = args.fresh ? null : loadCheckpoint(args.checkpoint, fingerprint);

  if (!checkpoint) {
    const uploadId = await initMultipartUpload(config, key);
    checkpoint = {
      provider: "aliyun-oss",
      bucket: config.bucket,
      endpoint: config.endpoint,
      key,
      uploadId,
      file: fingerprint,
      partSize: args.partSize,
      completedParts: []
    };
    saveCheckpoint(args.checkpoint, checkpoint);
    console.log(`Started multipart upload: ${uploadId}`);
  } else {
    console.log(`Resuming multipart upload: ${checkpoint.uploadId}`);
  }

  const completed = new Map((checkpoint.completedParts || []).map((part) => [part.partNumber, part]));
  const pendingParts = allParts.filter((part) => !completed.has(part.partNumber));
  let uploadedBytes = Array.from(completed.values()).reduce((sum, part) => sum + (part.size || 0), 0);
  let lastLogAt = Date.now();

  console.log(`Uploading ${path.basename(args.file)} (${formatBytes(stat.size)}) -> oss://${config.bucket}/${key}`);
  console.log(`Parts: ${allParts.length}, pending: ${pendingParts.length}, part size: ${formatBytes(args.partSize)}, concurrency: ${args.concurrency}`);

  const fileHandle = await fs.promises.open(args.file, "r");
  try {
    await runQueue(pendingParts, args.concurrency, async (part) => {
      const result = await uploadPart({
        config,
        key,
        uploadId: checkpoint.uploadId,
        fileHandle,
        part
      });
      completed.set(result.partNumber, result);
      checkpoint.completedParts = Array.from(completed.values()).sort((a, b) => a.partNumber - b.partNumber);
      saveCheckpoint(args.checkpoint, checkpoint);
      uploadedBytes += result.size;
      const now = Date.now();
      if (now - lastLogAt > 1500 || completed.size === allParts.length) {
        lastLogAt = now;
        const percent = ((uploadedBytes / stat.size) * 100).toFixed(2);
        console.log(`[${completed.size}/${allParts.length}] ${percent}% uploaded (${formatBytes(uploadedBytes)} / ${formatBytes(stat.size)})`);
      }
    });
  } finally {
    await fileHandle.close();
  }

  const parts = Array.from(completed.values()).sort((a, b) => a.partNumber - b.partNumber);
  if (parts.length !== allParts.length) {
    throw new Error(`Upload incomplete: ${parts.length}/${allParts.length} parts uploaded. Re-run the same command to resume.`);
  }

  console.log("Completing multipart upload...");
  await completeMultipartUpload({
    config,
    key,
    uploadId: checkpoint.uploadId,
    parts
  });

  fs.rmSync(args.checkpoint, { force: true });
  const url = publicObjectUrl(config, key);
  console.log(`Upload complete: ${url}`);

  if (args.updateResourceConfig) {
    updateResourceConfig(args.resourceConfig, url);
    console.log(`resourceZipUrl updated in: ${args.resourceConfig}`);
  }
};

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
