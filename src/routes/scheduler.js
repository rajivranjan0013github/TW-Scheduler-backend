import express from 'express';
import { getDBStatus } from '../config/db.js';
import { mockStore } from '../models/mockStore.js';
import ScheduledPost from '../models/ScheduledPost.js';
import PublishedPost from '../models/PublishedPost.js';
import Media from '../models/Media.js';
import Folder from '../models/Folder.js';
import SocialAccount from '../models/SocialAccount.js';
import CampaignChannel from '../models/CampaignChannel.js';
import { protect, authorize, resolveHandlerPreview } from '../middleware/auth.js';
import {
  addPostToQueue,
  assertPostQueueEditable,
  removePostFromQueue,
  syncPostInQueue,
} from '../queues/publisherQueue.js';
import { fetchFacebookPosts, fetchInstagramPosts } from '../queues/feedSyncWorker.js';
import { ensureFreshAccountToken, handleProviderAuthFailure } from '../services/tokenHealthService.js';
import { withProviderSyncSlot } from '../services/syncLeaseService.js';
import { fetchYoutubeVideos } from '../services/youtubeService.js';
import { normalizeChannelHandle } from '../utils/campaignChannels.js';

const router = express.Router();
const ADMIN_ROLES = ['owner', 'admin'];
const hasAdminAccess = (user) => ADMIN_ROLES.includes(user?.role) && user?.userType !== 'account_handler';

const getScopedUserId = (req) => {
  if (hasAdminAccess(req.user) && req.query.userId) {
    return req.query.userId;
  }
  return req.user._id;
};

const getActiveCampaignId = (req) => req.query.campaignId || req.body?.campaignId || null;

const requireCampaignId = (req, res) => {
  const campaignId = getActiveCampaignId(req);
  if (!campaignId) {
    res.status(400).json({ message: 'Campaign is required.' });
    return null;
  }
  return campaignId;
};

const idsToStrings = (items = []) => items
  .map((item) => item?._id ?? item)
  .filter((item) => item !== null && item !== undefined && item !== '')
  .map((item) => String(item));
const validScheduleModes = new Set(['auto', 'manual', 'hybrid']);
const terminalManualStatuses = new Set(['posted_manual', 'published', 'published_auto', 'cancelled']);
const cancellablePostStatuses = new Set(['scheduled', 'manual_ready', 'downloaded', 'paused', 'posted_manual']);
const dashboardUpcomingStatuses = ['scheduled', 'publishing'];
const MANUAL_POST_FEED_SYNC_MAX_PAGES = 1;
const MANUAL_POST_FEED_SYNC_LIMIT = 10;
const MANUAL_POST_AUTO_CHECK_FIRST_DELAY_MS = 10 * 60 * 1000;
const MANUAL_POST_AUTO_CHECK_SECOND_DELAY_MS = 30 * 60 * 1000;
const MANUAL_POST_AUTO_CHECK_INTERVAL_MS = 60 * 1000;
const MANUAL_POST_DOWNLOAD_VERIFICATION_LOOKBACK_MS = 15 * 60 * 1000;

const normalizeScheduleMode = (mode) => (
  validScheduleModes.has(mode) ? mode : 'auto'
);
const getScheduleRangeQuery = (query = {}) => {
  const range = {};
  const from = query.from ? new Date(query.from) : null;
  const to = query.to ? new Date(query.to) : null;

  if (from && !Number.isNaN(from.getTime())) {
    if (!String(query.from).includes('T')) {
      from.setHours(0, 0, 0, 0);
    }
    range.$gte = from;
  }

  if (to && !Number.isNaN(to.getTime())) {
    if (!String(query.to).includes('T')) {
      to.setHours(23, 59, 59, 999);
    }
    range.$lte = to;
  }

  return Object.keys(range).length > 0 ? { scheduledAt: range } : {};
};
const splitQueryList = (value) => String(value || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

export const getSchedulerPostListQuery = (campaignId, query = {}) => {
  const accountIds = splitQueryList(query.accountIds);
  const campaignChannelIds = splitQueryList(query.campaignChannelIds);
  const statuses = splitQueryList(query.statuses);
  const scheduleRange = getScheduleRangeQuery(query);
  const filters = {
    ...(campaignId ? { campaignId } : {}),
    ...(query.includeManualPostedRange === 'true' ? {} : scheduleRange),
  };

  if (query.includeManualPostedRange === 'true' && scheduleRange.scheduledAt) {
    filters.$and = [{
      $or: [
        { scheduledAt: scheduleRange.scheduledAt },
        { status: 'posted_manual', manualPostedAt: scheduleRange.scheduledAt },
      ],
    }];
  }

  if (query.includePastPaused === 'true' && filters.scheduledAt) {
    const scheduledAt = filters.scheduledAt;
    delete filters.scheduledAt;
    filters.$and = [
      ...(filters.$and || []),
      { $or: [{ status: 'paused' }, { scheduledAt }] },
    ];
  }

  if (statuses.length > 0) {
    filters.status = { $in: statuses };
  }

  if (accountIds.length > 0 || campaignChannelIds.length > 0) {
    filters.$or = [];
    if (accountIds.length > 0) {
      filters.$or.push({ socialAccountIds: { $in: accountIds } });
    }
    if (campaignChannelIds.length > 0) {
      filters.$or.push({ campaignChannelIds: { $in: campaignChannelIds } });
    }
  }

  return filters;
};
const populateSchedulerPostList = (query) => query
  .select('campaignId socialAccountIds campaignChannelIds mediaIds caption scheduledAt scheduleMode status publishSource manualDownloadedAt manualPostedAt manualConfirmedAt manualPostUrl publishError platformSpecifics publishResponseId createdAt updatedAt')
  .populate({ path: 'socialAccountIds', select: 'username name platform avatarUrl isConnected tokenStatus' })
  .populate({ path: 'campaignChannelIds', select: 'requestedHandle normalizedHandle displayName platform status socialAccountId assignedHandlerEmail assignedHandlerUserId' })
  .populate({ path: 'mediaIds', select: 'name type url thumbnailUrl folderId caption' })
  .sort({ scheduledAt: 1 })
  .lean();

const getInitialStatusForMode = (mode) => (
  mode === 'manual' ? 'manual_ready' : 'scheduled'
);

const shouldQueuePost = (post) => (
  ['auto', 'hybrid'].includes(post.scheduleMode || 'auto') && post.status === 'scheduled'
);

const getUniqueIds = (items = []) => (
  [...new Set(idsToStrings(items).filter(Boolean))]
);

const activeQueueStatuses = ['scheduled', 'manual_ready', 'downloaded', 'publishing', 'paused'];
const editableQueueStatuses = new Set(['scheduled', 'manual_ready', 'downloaded', 'paused']);
const allowedQueuePatchKeys = new Set(['scheduledAt', 'caption', 'status']);
const MANUAL_POST_COOLDOWN_MS = 6 * 60 * 60 * 1000;
let creatorAutoCheckIntervalId = null;

const createHttpError = (statusCode, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const normalizeQueuePatch = (post, patch) => {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw createHttpError(400, 'Each queue update must include a patch object.');
  }

  const unknownKeys = Object.keys(patch).filter((key) => !allowedQueuePatchKeys.has(key));
  if (unknownKeys.length > 0) {
    throw createHttpError(400, `Unsupported queue update field: ${unknownKeys[0]}.`);
  }

  const normalized = {};
  if (Object.prototype.hasOwnProperty.call(patch, 'scheduledAt')) {
    const scheduledAt = new Date(patch.scheduledAt);
    if (patch.scheduledAt === null || patch.scheduledAt === '' || Number.isNaN(scheduledAt.getTime())) {
      throw createHttpError(400, 'Choose a valid scheduled date and time.');
    }
    normalized.scheduledAt = scheduledAt;
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'caption')) {
    if (typeof patch.caption !== 'string') {
      throw createHttpError(400, 'Caption must be text.');
    }
    normalized.caption = patch.caption;
  }

  if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
    if (!editableQueueStatuses.has(patch.status)) {
      throw createHttpError(400, 'This queue status cannot be set from Edit Queue.');
    }
    const mode = post.scheduleMode || 'auto';
    if (patch.status === 'scheduled' && mode === 'manual') {
      throw createHttpError(400, 'A manual post must be resumed as ready for manual posting.');
    }
    if (patch.status === 'manual_ready' && mode !== 'manual') {
      throw createHttpError(400, 'Only a manual post can be resumed as ready for manual posting.');
    }
    normalized.status = patch.status;
  }

  if (Object.keys(normalized).length === 0) {
    throw createHttpError(400, 'No queue changes were provided.');
  }
  return normalized;
};

const getDateBoundary = (value, fallback) => {
  const date = value ? new Date(value) : fallback;
  return date && !Number.isNaN(date.getTime()) ? date : fallback;
};

const toDebugDate = (date) => ({
  local: date?.toString?.() || null,
  iso: date?.toISOString?.() || null,
  timestamp: date?.getTime?.() || null,
});

const summarizeTodayTrackingPost = (post) => ({
  _id: String(post._id || ''),
  accountId: String(post.accountId || ''),
  metaPostId: post.metaPostId || '',
  platform: post.platform || '',
  mediaType: post.mediaType || '',
  facebookVideoId: post.facebookVideoId || '',
  publishedAt: toDebugDate(post.publishedAt),
  lastSyncedAt: toDebugDate(post.lastSyncedAt),
  mediaUrl: post.mediaUrl || '',
  videoUrl: post.videoUrl || '',
  permalink: post.permalink || '',
  contentPreview: (post.content || '').slice(0, 120),
});

const isVideoPublishedPost = (post = {}) => {
  const mediaType = String(post.mediaType || '').toUpperCase();
  return mediaType.includes('VIDEO') || Boolean(post.videoUrl || post.facebookVideoId);
};

const getManualPostVerificationStart = (post) => {
  const downloadedAt = post.manualDownloadedAt ? new Date(post.manualDownloadedAt) : new Date();
  const downloadedAtMs = downloadedAt.getTime();
  const baseMs = Number.isFinite(downloadedAtMs) ? downloadedAtMs : Date.now();
  return new Date(baseMs - MANUAL_POST_DOWNLOAD_VERIFICATION_LOOKBACK_MS);
};

const getPostConnectedAccountIds = (post) => ([
  ...idsToStrings(post.socialAccountIds),
  ...idsToStrings((post.campaignChannelIds || [])
    .map((channel) => channel?.socialAccountId)
    .filter(Boolean)),
]);

const markManualPostAsPosted = async (
  post,
  user,
  {
    manualPostUrl = '',
    postedAt = null,
    verificationStatus = 'verified',
    verificationError = '',
  } = {}
) => {
  const confirmedAt = new Date();
  const candidatePostedAt = postedAt ? new Date(postedAt) : confirmedAt;
  const effectivePostedAt = !Number.isNaN(candidatePostedAt.getTime())
    && candidatePostedAt.getTime() <= confirmedAt.getTime()
    ? candidatePostedAt
    : confirmedAt;

  await removePostFromQueue(post._id);
  post.status = 'posted_manual';
  post.publishSource = 'creator';
  post.manualPostedAt = effectivePostedAt;
  post.manualConfirmedAt = confirmedAt;
  post.manualPostUrl = manualPostUrl;
  post.manualAutoCheckError = '';
  post.manualVerificationStatus = verificationStatus;
  post.manualVerificationError = verificationError;
  post.postedByUserId = user?._id || user || post.userId;
  await post.save();
  return post;
};

const getLatestVerifiedPublishedAt = (matchingPosts = []) => (
  matchingPosts.reduce((latest, item) => {
    const publishedAt = item?.publishedAt ? new Date(item.publishedAt) : null;
    if (!publishedAt || Number.isNaN(publishedAt.getTime()) || publishedAt.getTime() > Date.now()) {
      return latest;
    }
    return !latest || publishedAt > latest ? publishedAt : latest;
  }, null)
);

const getManualPostCooldown = async (post) => {
  const accountIds = getUniqueIds(getPostConnectedAccountIds(post));
  const campaignChannelIds = getUniqueIds(idsToStrings(post.campaignChannelIds));
  if (accountIds.length === 0 && campaignChannelIds.length === 0) return null;

  const cooldownStart = new Date(Date.now() - MANUAL_POST_COOLDOWN_MS);
  const [latestProviderPost, latestManualPost] = await Promise.all([
    accountIds.length > 0
      ? PublishedPost.findOne({
        accountId: { $in: accountIds },
        publishedAt: { $gte: cooldownStart },
      })
        .select('accountId publishedAt platform metaPostId')
        .sort({ publishedAt: -1 })
        .lean()
      : null,
    ScheduledPost.findOne({
      _id: { $ne: post._id },
      status: 'posted_manual',
      manualPostedAt: { $gte: cooldownStart },
      $or: [
        ...(accountIds.length > 0 ? [{ socialAccountIds: { $in: accountIds } }] : []),
        ...(campaignChannelIds.length > 0 ? [{ campaignChannelIds: { $in: campaignChannelIds } }] : []),
      ],
    })
      .select('socialAccountIds campaignChannelIds manualPostedAt scheduleMode')
      .sort({ manualPostedAt: -1 })
      .lean(),
  ]);

  const providerPublishedAt = latestProviderPost?.publishedAt ? new Date(latestProviderPost.publishedAt) : null;
  const manualPublishedAt = latestManualPost?.manualPostedAt ? new Date(latestManualPost.manualPostedAt) : null;
  const latestPost = manualPublishedAt && (!providerPublishedAt || manualPublishedAt > providerPublishedAt)
    ? {
      accountId: latestManualPost.socialAccountIds?.[0] || '',
      campaignChannelId: latestManualPost.campaignChannelIds?.[0] || '',
      platform: '',
      metaPostId: '',
      lastPublishedAt: latestManualPost.manualPostedAt,
      source: 'manual',
    }
    : latestProviderPost
      ? {
        accountId: latestProviderPost.accountId,
        campaignChannelId: '',
        platform: latestProviderPost.platform || '',
        metaPostId: latestProviderPost.metaPostId || '',
        lastPublishedAt: latestProviderPost.publishedAt,
        source: 'provider',
      }
      : null;

  if (!latestPost?.lastPublishedAt) return null;
  const unlocksAt = new Date(new Date(latestPost.lastPublishedAt).getTime() + MANUAL_POST_COOLDOWN_MS);
  return {
    accountId: String(latestPost.accountId || ''),
    campaignChannelId: String(latestPost.campaignChannelId || ''),
    platform: latestPost.platform,
    metaPostId: latestPost.metaPostId,
    source: latestPost.source,
    lastPublishedAt: latestPost.lastPublishedAt,
    unlocksAt,
    remainingMs: Math.max(0, unlocksAt.getTime() - Date.now()),
  };
};

const syncRecentFeedForManualPost = async (post, { verificationStart } = {}) => {
  const accountIds = getUniqueIds(getPostConnectedAccountIds(post));
  if (accountIds.length === 0) {
    return { accountsChecked: [], syncedPosts: [], matchingPosts: [], errors: [] };
  }

  const accounts = await SocialAccount.find({
    _id: { $in: accountIds },
    isConnected: true,
    platform: { $in: ['facebook', 'instagram', 'youtube'] },
  });
  const syncedPosts = [];
  const matchingPosts = [];
  const errors = [];

  for (const account of accounts) {
    try {
      const freshAccount = await ensureFreshAccountToken(account);
      const fetchedPosts = await withProviderSyncSlot(freshAccount.platform, async () => {
        if (freshAccount.platform === 'facebook') {
          return fetchFacebookPosts(freshAccount, {
            maxPages: MANUAL_POST_FEED_SYNC_MAX_PAGES,
            limit: MANUAL_POST_FEED_SYNC_LIMIT,
            includeMetrics: false,
          });
        }
        if (freshAccount.platform === 'instagram') {
          return fetchInstagramPosts(freshAccount, {
            maxPages: MANUAL_POST_FEED_SYNC_MAX_PAGES,
            limit: MANUAL_POST_FEED_SYNC_LIMIT,
          });
        }
        if (freshAccount.platform === 'youtube') {
          return fetchYoutubeVideos(freshAccount);
        }
        return [];
      });

      for (const postData of fetchedPosts) {
        const cachedPost = await PublishedPost.findOneAndUpdate(
          { userId: freshAccount.userId, metaPostId: postData.metaPostId },
          {
            userId: freshAccount.userId,
            campaignId: freshAccount.campaignId || post.campaignId,
            accountId: freshAccount._id,
            ...postData,
            lastSyncedAt: new Date(),
            ...(postData.latestViews !== undefined && { latestViews: postData.latestViews }),
            ...(postData.latestLikes !== undefined && { latestLikes: postData.latestLikes }),
            ...(postData.latestComments !== undefined && { latestComments: postData.latestComments }),
          },
          { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
        ).lean();

        syncedPosts.push(cachedPost);
        const publishedAt = cachedPost?.publishedAt ? new Date(cachedPost.publishedAt).getTime() : NaN;
        if (Number.isFinite(publishedAt) && publishedAt >= verificationStart.getTime()) {
          matchingPosts.push(cachedPost);
        }
      }
    } catch (error) {
      errors.push({
        accountId: String(account._id || ''),
        platform: account.platform || '',
        message: error.message,
      });
      await handleProviderAuthFailure(account, error, error.message);
      console.error('[manual-posted] live feed fetch failed', {
        scheduledPostId: String(post._id || ''),
        accountId: String(account._id || ''),
        platform: account.platform || '',
        message: error.message,
      });
    }
  }

  return {
    accountsChecked: accounts.map((account) => ({
      _id: String(account._id || ''),
      platform: account.platform || '',
      username: account.username || '',
      providerAccountId: account.accountId || '',
    })),
    syncedPosts,
    matchingPosts,
    errors,
  };
};

const getManualPostActorId = (post) => {
  const assignedChannel = (post.campaignChannelIds || []).find((channel) => channel?.assignedHandlerUserId);
  if (assignedChannel?.assignedHandlerUserId) return assignedChannel.assignedHandlerUserId;
  const account = (post.socialAccountIds || []).find((item) => item?.userId);
  return account?.userId || post.userId;
};

export const runCreatorAutoPostedCheck = async ({ limit = 20 } = {}) => {
  const isConnected = getDBStatus();
  if (!isConnected) {
    return { checked: 0, marked: 0, posts: [], skipped: [] };
  }

  const nowMs = Date.now();
  const cutoff = new Date(nowMs - MANUAL_POST_AUTO_CHECK_FIRST_DELAY_MS);
  const candidates = await ScheduledPost.find({
    scheduleMode: { $in: ['manual', 'hybrid'] },
    status: { $nin: ['posted_manual', 'published', 'published_auto', 'failed', 'cancelled'] },
    manualDownloadedAt: { $exists: true, $ne: null, $lte: cutoff },
    $or: [
      { manualPostedAt: { $exists: false } },
      { manualPostedAt: null },
    ],
    $and: [{
      $or: [
        { manualAutoCheckCount: { $exists: false } },
        { manualAutoCheckCount: { $lt: 2 } },
      ],
    }],
  })
    .populate('socialAccountIds')
    .populate('campaignChannelIds')
    .populate('mediaIds')
    .sort({ manualDownloadedAt: 1 })
    .limit(limit);

  const markedPosts = [];
  const skipped = [];

  for (const post of candidates) {
    const autoCheckCount = Number(post.manualAutoCheckCount || (post.manualAutoCheckedAt ? 1 : 0));
    const downloadedAtMs = post.manualDownloadedAt ? new Date(post.manualDownloadedAt).getTime() : NaN;
    const elapsedMs = Number.isFinite(downloadedAtMs) ? nowMs - downloadedAtMs : 0;
    const nextDelayMs = autoCheckCount <= 0
      ? MANUAL_POST_AUTO_CHECK_FIRST_DELAY_MS
      : MANUAL_POST_AUTO_CHECK_SECOND_DELAY_MS;

    if (autoCheckCount >= 2 || elapsedMs < nextDelayMs) {
      continue;
    }

    const verificationStart = getManualPostVerificationStart(post);
    const verification = await syncRecentFeedForManualPost(post, { verificationStart });
    post.manualAutoCheckedAt = new Date();
    post.manualAutoCheckCount = autoCheckCount + 1;
    if (verification.accountsChecked.length === 0) {
      post.manualAutoCheckError = 'No connected accounts available for auto-check.';
      await post.save();
      skipped.push({ postId: String(post._id), reason: 'no_connected_accounts' });
      continue;
    }

    if (verification.matchingPosts.length === 0) {
      post.manualAutoCheckError = 'No live post detected during auto-check.';
      await post.save();
      skipped.push({
        postId: String(post._id),
        reason: 'not_detected',
        accountsChecked: verification.accountsChecked.length,
        syncedCount: verification.syncedPosts.length,
        errors: verification.errors,
      });
      continue;
    }

    post.manualAutoCheckError = '';
    const updatedPost = await markManualPostAsPosted(post, getManualPostActorId(post), {
      postedAt: getLatestVerifiedPublishedAt(verification.matchingPosts),
    });
    markedPosts.push(updatedPost);
  }

  return {
    checked: candidates.length,
    marked: markedPosts.length,
    posts: markedPosts,
    skipped,
  };
};

let isCreatorAutoCheckRunning = false;

export const startCreatorAutoCheckInterval = () => {
  const isEnabled = process.env.ENABLE_BACKGROUND_SYNC !== undefined
    ? process.env.ENABLE_BACKGROUND_SYNC === 'true'
    : process.env.NODE_ENV === 'production';

  if (!isEnabled) {
    console.info('[creator-auto-check] Background creator auto-check disabled (ENABLE_BACKGROUND_SYNC is false).');
    return;
  }

  if (creatorAutoCheckIntervalId) {
    clearInterval(creatorAutoCheckIntervalId);
  }

  creatorAutoCheckIntervalId = setInterval(async () => {
    if (isCreatorAutoCheckRunning) return;
    isCreatorAutoCheckRunning = true;
    try {
      await runCreatorAutoPostedCheck();
    } catch (error) {
      console.error('[creator-auto-check] failed:', error.message);
    } finally {
      isCreatorAutoCheckRunning = false;
    }
  }, MANUAL_POST_AUTO_CHECK_INTERVAL_MS);
};

const canAccessManualPost = async (post, user) => {
  if (!post || !user) return false;
  if (hasAdminAccess(user)) return true;
  if (String(post.userId) === String(user._id)) return true;

  const postAccountIds = idsToStrings(post.socialAccountIds);
  if (postAccountIds.length > 0) {
    const ownedAccount = await SocialAccount.exists({
      _id: { $in: postAccountIds },
      userId: user._id,
    });
    if (ownedAccount) return true;
  }

  const postChannelIds = idsToStrings(post.campaignChannelIds);
  if (postChannelIds.length === 0) return false;
  const userEmail = (user.email || '').trim().toLowerCase();
  const assignedChannel = await CampaignChannel.exists({
    _id: { $in: postChannelIds },
    $or: [
      { assignedHandlerUserId: user._id },
      ...(userEmail ? [{ assignedHandlerEmail: userEmail }] : []),
    ],
  });

  return Boolean(assignedChannel);
};

const withPostCaption = (platformSpecifics, postCaption, type) => {
  const nextSpecifics = platformSpecifics
    ? { ...platformSpecifics }
    : { type: type || 'reels' };

  if (nextSpecifics.youtube) {
    nextSpecifics.youtube = {
      ...nextSpecifics.youtube,
      description: typeof nextSpecifics.youtube.description === 'string'
        ? nextSpecifics.youtube.description
        : postCaption,
    };
  }

  return nextSpecifics;
};

export const validateYoutubePublishingSpecifics = ({ youtube, mediaTypes = [] } = {}) => {
  if (!youtube || typeof youtube !== 'object') return 'YouTube publishing details are required.';
  const title = String(youtube.title || '').trim();
  const description = typeof youtube.description === 'string' ? youtube.description : '';
  if (!title) return 'Enter a YouTube video title.';
  if (Array.from(title).length > 100) return 'YouTube title must be 100 characters or fewer.';
  if (Buffer.byteLength(description, 'utf8') > 5000) return 'YouTube description must be 5,000 bytes or fewer.';
  if (!['public', 'private', 'unlisted'].includes(youtube.privacyStatus)) {
    return 'Choose a YouTube privacy setting: public, private, or unlisted.';
  }
  if (typeof youtube.selfDeclaredMadeForKids !== 'boolean') {
    return 'Choose whether the YouTube video is made for kids.';
  }
  if (youtube.communityGuidelinesCertified !== true) {
    return 'Confirm that the upload complies with the YouTube Community Guidelines.';
  }
  if (mediaTypes.length > 0 && mediaTypes.some((type) => type !== 'video')) {
    return 'YouTube API publishing requires a video file.';
  }
  return '';
};

export const getTargetPlatforms = async (targets) => {
  const accountIds = getUniqueIds(targets.map((target) => target.socialAccountId));
  const channelIds = getUniqueIds(targets.map((target) => target.campaignChannelId));
  const [accounts, channels] = await Promise.all([
    accountIds.length
      ? SocialAccount.find({ _id: { $in: accountIds } }).select('platform').lean()
      : [],
    channelIds.length
      ? CampaignChannel.find({ _id: { $in: channelIds } }).select('platform').lean()
      : [],
  ]);
  return new Set([...accounts, ...channels].map((item) => item.platform).filter(Boolean));
};

const getAccountMatchHandles = (account = {}) => (
  [
    normalizeChannelHandle(account.username),
    normalizeChannelHandle(account.name),
    normalizeChannelHandle(account.accountId),
  ].filter(Boolean)
);

const normalizeChannelTargets = ({ channelTargets = [], socialAccountIds = [], campaignChannelIds = [] } = {}) => {
  const normalizedTargets = channelTargets
    .map((target) => ({
      socialAccountId: target?.socialAccountId || null,
      campaignChannelId: target?.campaignChannelId || null,
    }))
    .filter((target) => target.socialAccountId || target.campaignChannelId);

  if (normalizedTargets.length > 0) return normalizedTargets;

  const accountIds = getUniqueIds(socialAccountIds);
  const channelIds = getUniqueIds(campaignChannelIds);
  if (accountIds.length > 0) {
    return accountIds.map((accountId, index) => ({
      socialAccountId: accountId,
      campaignChannelId: channelIds[index] || null,
    }));
  }

  return channelIds.map((channelId) => ({
    socialAccountId: null,
    campaignChannelId: channelId,
  }));
};

const validateSchedulingAccess = async ({ campaignId, socialAccountIds, campaignChannelIds, channelTargets, mediaIds, allowDisconnectedAccounts = false }) => {
  const accountIds = idsToStrings(socialAccountIds);
  const channelIds = idsToStrings(campaignChannelIds);
  const targets = normalizeChannelTargets({ channelTargets, socialAccountIds, campaignChannelIds });
  const mediaIdList = idsToStrings(mediaIds);

  if (targets.length === 0 || mediaIdList.length === 0) {
    return { ok: false, message: 'Must select publishing channels and at least one media file' };
  }

  const mediaItems = await Media.find({ _id: { $in: mediaIdList }, campaignId }).select('_id socialAccountIds');
  if (mediaItems.length !== mediaIdList.length) {
    return { ok: false, message: 'One or more selected media assets were not found.' };
  }

  if (!allowDisconnectedAccounts) {
    if (accountIds.length === 0) {
      return { ok: false, message: 'One or more selected publishing channels are not connected.' };
    }
    const accounts = await CampaignChannel.find({
      campaignId,
      status: 'verified',
      socialAccountId: { $in: accountIds },
    }).select('socialAccountId');
    const verifiedAccountIds = new Set(accounts.map((channel) => String(channel.socialAccountId)));

    if (!accountIds.every((accountId) => verifiedAccountIds.has(String(accountId)))) {
      return { ok: false, message: 'One or more selected publishing channels are not connected.' };
    }
    return { ok: true };
  }

  if (channelIds.length > 0) {
    const channels = await CampaignChannel.find({
      _id: { $in: channelIds },
      campaignId,
    }).select('_id status socialAccountId assignedHandlerEmail assignedHandlerUserId').lean();
    if (channels.length !== getUniqueIds(channelIds).length) {
      return { ok: false, message: 'One or more selected channels are not assigned to this campaign.' };
    }
    const unusableManualChannel = channels.some((channel) => (
      channel.status !== 'verified'
      && !channel.socialAccountId
      && !channel.assignedHandlerEmail
      && !channel.assignedHandlerUserId
    ));
    if (unusableManualChannel) {
      return { ok: false, message: 'Assign a handler email before scheduling an unverified channel manually.' };
    }
  }

  if (accountIds.length === 0) {
    return { ok: true };
  }

  const selectedAccounts = await SocialAccount.find({ _id: { $in: accountIds } })
    .select('_id platform username name accountId')
    .lean();
  if (selectedAccounts.length !== accountIds.length) {
    return { ok: false, message: 'One or more selected publishing channels were not found.' };
  }

  const accountKeys = new Set(
    selectedAccounts.flatMap((account) => (
      getAccountMatchHandles(account).map((handle) => `${account.platform}:${handle}`)
    ))
  );
  const assignedChannels = await CampaignChannel.find({ campaignId })
    .select('platform normalizedHandle')
    .lean();
  const assignedKeys = new Set(
    assignedChannels.map((channel) => `${channel.platform}:${normalizeChannelHandle(channel.normalizedHandle)}`)
  );

  const allAccountsAssigned = selectedAccounts.every((account) => (
    getAccountMatchHandles(account).some((handle) => assignedKeys.has(`${account.platform}:${handle}`))
  ));
  if (!allAccountsAssigned || accountKeys.size === 0) {
    return { ok: false, message: 'One or more selected channels are not assigned to this campaign.' };
  }

  return { ok: true };
};

export const validatePersonalSchedulingAccess = async ({ userId, socialAccountIds, campaignChannelIds, channelTargets, mediaIds }) => {
  const accountIds = getUniqueIds(idsToStrings(socialAccountIds));
  const channelIds = getUniqueIds(idsToStrings(campaignChannelIds));
  const targets = normalizeChannelTargets({ channelTargets, socialAccountIds, campaignChannelIds });
  const mediaIdList = getUniqueIds(idsToStrings(mediaIds));

  if (targets.length === 0 || mediaIdList.length === 0) {
    return { ok: false, message: 'Must select publishing channels and at least one media file' };
  }
  if (channelIds.length > 0 || targets.some((target) => target.campaignChannelId)) {
    return { ok: false, message: 'Campaign channels cannot be used for a personal post.' };
  }
  if (accountIds.length !== targets.length) {
    return { ok: false, message: 'Every personal publishing target must be a connected social account.' };
  }

  const [accounts, mediaItems] = await Promise.all([
    SocialAccount.find({
      _id: { $in: accountIds },
      userId,
      isConnected: true,
    }).select('_id'),
    Media.find({
      _id: { $in: mediaIdList },
      userId,
      scope: 'personal',
      campaignId: null,
    }).select('_id'),
  ]);

  if (accounts.length !== accountIds.length) {
    return { ok: false, message: 'One or more selected publishing channels are not owned by this creator.' };
  }
  if (mediaItems.length !== mediaIdList.length) {
    return { ok: false, message: 'One or more selected personal media assets were not found.' };
  }

  return { ok: true };
};

// @desc    Get all scheduled and published posts
// @route   GET /api/scheduler
// @access  Private
router.get('/dashboard-summary', protect, async (req, res) => {
  try {
    const isConnected = getDBStatus();
    if (!isConnected) {
      const accountIds = new Set(String(req.query.accountIds || '').split(',').filter(Boolean));
      const upcoming = mockStore.scheduledPosts
        .filter((post) => dashboardUpcomingStatuses.includes(post.status))
        .filter((post) => (
          accountIds.size === 0
          || (post.socialAccountIds || []).some((accountId) => accountIds.has(String(accountId?._id || accountId)))
        ))
        .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
      return res.status(200).json({
        upcomingCount: upcoming.length,
        upcomingPosts: upcoming.slice(0, 3),
      });
    }

    const campaignId = requireCampaignId(req, res);
    if (!campaignId) return;
    const accountIds = String(req.query.accountIds || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const query = {
      campaignId,
      status: { $in: dashboardUpcomingStatuses },
    };
    if (accountIds.length > 0) {
      query.socialAccountIds = { $in: accountIds };
    }

    const [upcomingCount, upcomingPosts] = await Promise.all([
      ScheduledPost.countDocuments(query),
      populateSchedulerPostList(ScheduledPost.find(query).limit(3)),
    ]);

    res.status(200).json({ upcomingCount, upcomingPosts });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

router.get('/', protect, resolveHandlerPreview, async (req, res) => {
  try {
    const isConnected = getDBStatus();
    if (!isConnected) {
      // Sort in-memory posts by date
      const rangeQuery = getScheduleRangeQuery(req.query);
      const sorted = [...mockStore.scheduledPosts]
        .filter((post) => {
          const scheduledAt = new Date(post.scheduledAt);
          if (rangeQuery.scheduledAt?.$gte && scheduledAt < rangeQuery.scheduledAt.$gte) return false;
          if (rangeQuery.scheduledAt?.$lte && scheduledAt > rangeQuery.scheduledAt.$lte) return false;
          return true;
        })
        .map(post => {
          if (post.status === 'published' || post.status === 'published_auto') {
            return {
              ...post,
              latestViews: 1250,
              latestLikes: 84,
              latestComments: 12,
              lastSyncedAt: new Date(),
              permalink: 'https://instagram.com',
              viewsSource: 'instagram',
              publishedAt: post.scheduledAt,
            };
          }
          return post;
        })
        .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
      return res.status(200).json(sorted);
    }

    let campaignId = getActiveCampaignId(req);
    const requestedAccountIds = splitQueryList(req.query.accountIds);

    // If campaignId was not provided, attempt to resolve it from the requested accounts
    if (!campaignId && requestedAccountIds.length > 0) {
      const requestedAccounts = await SocialAccount.find({ _id: { $in: requestedAccountIds } })
        .select('platform username name accountId')
        .lean();
      const handleClauses = requestedAccounts.flatMap((account) => (
        [account.username, account.name, account.accountId]
          .map(normalizeChannelHandle)
          .filter(Boolean)
          .map((normalizedHandle) => ({ platform: account.platform, normalizedHandle }))
      ));
      const channelMatch = {
        $or: [
          { _id: { $in: requestedAccountIds } },
          { socialAccountId: { $in: requestedAccountIds } },
          ...handleClauses,
        ],
      };
      const matchedChannel = await CampaignChannel.findOne(channelMatch).select('campaignId').lean();
      if (matchedChannel?.campaignId) {
        campaignId = String(matchedChannel.campaignId);
      }
    }

    // If still missing and user is an account_handler, resolve from their assigned channels
    if (!campaignId && req.user?.userType === 'account_handler') {
      const userEmail = (req.user.email || '').trim().toLowerCase();
      const creatorAccounts = await SocialAccount.find({ userId: req.user._id }).select('_id').lean();
      const creatorAccountIds = creatorAccounts.map((a) => a._id);
      const creatorChannel = await CampaignChannel.findOne({
        $or: [
          { assignedHandlerUserId: req.user._id },
          ...(userEmail ? [{ assignedHandlerEmail: userEmail }] : []),
          ...(creatorAccountIds.length > 0 ? [{ socialAccountId: { $in: creatorAccountIds } }] : []),
        ],
      }).select('campaignId').lean();
      if (creatorChannel?.campaignId) {
        campaignId = String(creatorChannel.campaignId);
      }
    }

    const isCreatorUser = req.user?.userType === 'account_handler';
    const isAccountScopedRequest = requestedAccountIds.length > 0;
    const canBypassCampaignRequirement = isCreatorUser || (hasAdminAccess(req.user) && isAccountScopedRequest);

    if (!campaignId && !canBypassCampaignRequirement) {
      return res.status(400).json({ message: 'Campaign is required.' });
    }

    let matchingCampaignChannelIds = [];

    if (requestedAccountIds.length > 0) {
      const requestedAccounts = await SocialAccount.find({ _id: { $in: requestedAccountIds } })
        .select('platform username name accountId')
        .lean();
      const handleClauses = requestedAccounts.flatMap((account) => (
        [account.username, account.name, account.accountId]
          .map(normalizeChannelHandle)
          .filter(Boolean)
          .map((normalizedHandle) => ({ platform: account.platform, normalizedHandle }))
      ));
      const channelMatch = {
        ...(campaignId ? { campaignId } : {}),
        $or: [
          { _id: { $in: requestedAccountIds } },
          { socialAccountId: { $in: requestedAccountIds } },
          ...handleClauses,
        ],
      };
      matchingCampaignChannelIds = await CampaignChannel.find(channelMatch).distinct('_id');
    }

    let creatorAccountIds = [];
    let creatorChannelIdStrings = new Set();
    if (isCreatorUser) {
      const userEmail = (req.user.email || '').trim().toLowerCase();
      const creatorAccounts = await SocialAccount.find({ userId: req.user._id }).select('_id').lean();
      creatorAccountIds = creatorAccounts.map((a) => String(a._id));
      const creatorAccountIdSet = new Set(creatorAccountIds);

      const creatorChannels = await CampaignChannel.find({
        ...(campaignId ? { campaignId } : {}),
        $or: [
          { assignedHandlerUserId: req.user._id },
          ...(userEmail ? [{ assignedHandlerEmail: userEmail }] : []),
          ...(creatorAccountIds.length > 0 ? [{ socialAccountId: { $in: creatorAccountIds } }] : []),
        ],
      }).select('_id socialAccountId').lean();

      creatorChannelIdStrings = new Set(creatorChannels.map((c) => String(c._id)));
      const creatorSocialAccountIdStrings = new Set(creatorChannels.map((c) => String(c.socialAccountId)).filter(Boolean));

      // Security check for creator: if specific accounts were requested, ensure they belong to this creator
      if (requestedAccountIds.length > 0) {
        const isAuthorized = requestedAccountIds.every((accId) => (
          creatorAccountIdSet.has(accId) || creatorChannelIdStrings.has(accId) || creatorSocialAccountIdStrings.has(accId)
        ));
        if (!isAuthorized) {
          return res.status(403).json({ message: 'You do not have access to one or more selected accounts.' });
        }
      }

      if (matchingCampaignChannelIds.length > 0) {
        matchingCampaignChannelIds = matchingCampaignChannelIds.filter((id) => creatorChannelIdStrings.has(String(id)));
      } else if (campaignId && requestedAccountIds.length === 0) {
        matchingCampaignChannelIds = creatorChannels.map((c) => c._id);
      }
    }

    let effectiveQuery = { ...req.query };
    if (!campaignId && isCreatorUser && requestedAccountIds.length === 0) {
      effectiveQuery.accountIds = creatorAccountIds.join(',');
      effectiveQuery.campaignChannelIds = Array.from(creatorChannelIdStrings).join(',');
    } else {
      effectiveQuery.campaignChannelIds = matchingCampaignChannelIds.join(',');
    }

    const posts = await populateSchedulerPostList(
      ScheduledPost.find(getSchedulerPostListQuery(campaignId, effectiveQuery)).limit(500)
    );
    
    // Enrich with PublishedPost metrics
    const allMetaIds = [];
    const postMetaIdsMap = new Map(); // post._id -> array of metaPostIds
    
    posts.forEach(post => {
      if (post.publishResponseId) {
        let ids = [];
        try {
          const parsed = JSON.parse(post.publishResponseId);
          if (Array.isArray(parsed)) {
            ids = parsed.map(item => item.publishId || item.id || item).filter(Boolean).map(String);
          } else if (parsed && typeof parsed === 'object') {
            ids = [parsed.publishId || parsed.id || parsed].filter(Boolean).map(String);
          } else {
            ids = [String(post.publishResponseId)];
          }
        } catch (e) {
          ids = [String(post.publishResponseId)];
        }
        if (ids.length > 0) {
          postMetaIdsMap.set(String(post._id), ids);
          allMetaIds.push(...ids);
        }
      }
    });

    const manualUrls = posts.map(p => p.manualPostUrl).filter(Boolean);
    
    const query = { $or: [] };
    if (allMetaIds.length > 0) query.$or.push({ metaPostId: { $in: allMetaIds } });
    if (manualUrls.length > 0) query.$or.push({ permalink: { $in: manualUrls } });
    
    const publishedPosts = (allMetaIds.length > 0 || manualUrls.length > 0)
      ? await PublishedPost.find(query)
          .select('metaPostId latestViews latestLikes latestComments lastSyncedAt permalink viewsSource publishedAt content accountId')
          .lean()
      : [];
    
    const metaIdToPubMap = new Map(publishedPosts.filter(p => p.metaPostId).map(p => [p.metaPostId, p]));
    const permalinkToPubMap = new Map(publishedPosts.filter(p => p.permalink).map(p => [p.permalink, p]));

    // Heuristic matching fallback for unmatched completed posts (e.g. manual posts with empty manualPostUrl)
    const unmatchedPosts = posts.filter(p => {
      const isCompleted = ['published', 'published_auto', 'posted_manual'].includes(p.status);
      if (!isCompleted) return false;
      const metaIds = postMetaIdsMap.get(String(p._id)) || [];
      const hasIdMatch = metaIds.some(id => metaIdToPubMap.has(id));
      const hasUrlMatch = p.manualPostUrl && permalinkToPubMap.has(p.manualPostUrl);
      return !hasIdMatch && !hasUrlMatch;
    });

    if (unmatchedPosts.length > 0) {
      const accountIds = getUniqueIds(unmatchedPosts.flatMap(p => p.socialAccountIds || []));
      const timestamps = unmatchedPosts
        .map((p) => new Date(p.manualPostedAt || p.scheduledAt).getTime())
        .filter(Number.isFinite);
      const minDate = timestamps.length ? new Date(Math.min(...timestamps) - 7 * 24 * 60 * 60 * 1000) : null;
      const maxDate = timestamps.length ? new Date(Math.max(...timestamps) + 7 * 24 * 60 * 60 * 1000) : null;
      const candidatePubs = accountIds.length > 0
        ? await PublishedPost.find({
            accountId: { $in: accountIds },
            ...(minDate && maxDate ? { publishedAt: { $gte: minDate, $lte: maxDate } } : {}),
          })
          .select('accountId metaPostId latestViews latestLikes latestComments lastSyncedAt permalink viewsSource publishedAt content')
          .limit(1000)
          .lean()
        : [];
      
      const pubsByAccount = new Map();
      candidatePubs.forEach(pub => {
        const accId = String(pub.accountId);
        if (!pubsByAccount.has(accId)) pubsByAccount.set(accId, []);
        pubsByAccount.get(accId).push(pub);
      });
      
      const normalizeString = (str) => {
        if (!str) return '';
        return str.toLowerCase().replace(/[^a-z0-9]/g, '');
      };
      
      unmatchedPosts.forEach(post => {
        const postAccounts = idsToStrings(post.socialAccountIds || []);
        const postTime = new Date(post.manualPostedAt || post.scheduledAt).getTime();
        const ONE_DAY_MS = 24 * 60 * 60 * 1000;
        
        let bestMatch = null;
        
        for (const accId of postAccounts) {
          const pubs = pubsByAccount.get(accId) || [];
          
          // Filter candidate posts published within 24 hours of scheduled/manual time
          const timeCandidates = pubs.filter(pub => {
            const pubTime = new Date(pub.publishedAt).getTime();
            return Math.abs(pubTime - postTime) <= ONE_DAY_MS;
          });
          
          if (timeCandidates.length === 0) continue;
          
          if (timeCandidates.length === 1) {
            bestMatch = timeCandidates[0];
            break;
          }
          
          // Match by caption similarity (using alphanumeric normalized string check)
          const postNorm = normalizeString(post.caption).substring(0, 20);
          if (postNorm) {
            const captionMatch = timeCandidates.find(pub => {
              const pubNorm = normalizeString(pub.content);
              return pubNorm.includes(postNorm) || postNorm.includes(pubNorm.substring(0, 20));
            });
            if (captionMatch) {
              bestMatch = captionMatch;
              break;
            }
          }
          
          // Take closest time match
          bestMatch = timeCandidates.sort((a, b) => {
            const aDiff = Math.abs(new Date(a.publishedAt).getTime() - postTime);
            const bDiff = Math.abs(new Date(b.publishedAt).getTime() - postTime);
            return aDiff - bDiff;
          })[0];
        }
        
        if (bestMatch) {
          postMetaIdsMap.set(String(post._id), [bestMatch.metaPostId]);
          metaIdToPubMap.set(bestMatch.metaPostId, bestMatch);
        }
      });
    }

    const enrichedPosts = posts.map(post => {
      const matchingPubs = [];
      
      const metaIds = postMetaIdsMap.get(String(post._id)) || [];
      metaIds.forEach(metaId => {
        if (metaIdToPubMap.has(metaId)) {
          matchingPubs.push(metaIdToPubMap.get(metaId));
        }
      });
      
      if (post.manualPostUrl && permalinkToPubMap.has(post.manualPostUrl)) {
        matchingPubs.push(permalinkToPubMap.get(post.manualPostUrl));
      }
      
      if (matchingPubs.length > 0) {
        const totalViews = matchingPubs.reduce((sum, p) => sum + (p.latestViews || 0), 0);
        const totalLikes = matchingPubs.reduce((sum, p) => sum + (p.latestLikes || 0), 0);
        const totalComments = matchingPubs.reduce((sum, p) => sum + (p.latestComments || 0), 0);
        const primaryPub = matchingPubs[0];
        const platformBreakdown = matchingPubs.map((p) => ({
          platform: p.platform,
          accountId: p.accountId,
          views: p.latestViews || 0,
          likes: p.latestLikes || 0,
          comments: p.latestComments || 0,
          permalink: p.permalink,
        }));
        
        return {
          ...post,
          latestViews: totalViews,
          latestLikes: totalLikes,
          latestComments: totalComments,
          platformBreakdown,
          lastSyncedAt: primaryPub.lastSyncedAt,
          permalink: primaryPub.permalink,
          viewsSource: primaryPub.viewsSource,
          publishedAt: primaryPub.publishedAt,
        };
      }
      return post;
    });

    res.status(200).json(enrichedPosts);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Create a scheduled post
// @route   POST /api/scheduler
// @access  Private (Owner, Admin, Editor)
router.post('/', protect, resolveHandlerPreview, authorize('owner', 'admin', 'editor'), async (req, res) => {
  const { socialAccountIds, campaignChannelIds, channelTargets, mediaIds, caption, scheduledAt, platformSpecifics } = req.body;
  const scheduleMode = normalizeScheduleMode(req.body.scheduleMode);

  try {
    const isConnected = getDBStatus();
    const campaignId = getActiveCampaignId(req);
    const isPersonalCreatorPost = !campaignId && req.user?.userType === 'account_handler';
    if (!campaignId && !isPersonalCreatorPost) {
      return res.status(400).json({ message: 'Campaign is required.' });
    }
    const scheduledDate = new Date(scheduledAt);
    if (Number.isNaN(scheduledDate.getTime()) || scheduledDate.getTime() < Date.now() - 2 * 60 * 1000) {
      return res.status(400).json({ message: 'Choose a valid publish date and time that is not in the past.' });
    }
    let postCaption = caption || '';

    if (!isConnected) {
      if (!postCaption && mediaIds?.[0]) {
        const mediaItem = mockStore.media.find(m => String(m._id) === String(mediaIds[0]));
        postCaption = mediaItem?.caption || '';
      }
      const targets = normalizeChannelTargets({ channelTargets, socialAccountIds, campaignChannelIds });
      const newPosts = targets.map((target) => ({
        _id: `sp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        userId: req.user._id,
        ...(campaignId ? { campaignId } : {}),
        socialAccountIds: target.socialAccountId ? [target.socialAccountId] : [],
        campaignChannelIds: target.campaignChannelId ? [target.campaignChannelId] : [],
        mediaIds,
        caption: postCaption,
        scheduledAt: scheduledDate,
        scheduleMode,
        status: getInitialStatusForMode(scheduleMode),
        platformSpecifics: withPostCaption(platformSpecifics, postCaption, platformSpecifics?.type || 'reels'),
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
      mockStore.scheduledPosts.push(...newPosts);
      return targets.length === 1
        ? res.status(201).json(newPosts[0])
        : res.status(201).json({
          message: `Successfully scheduled ${newPosts.length} posts.`,
          postsCount: newPosts.length,
          posts: newPosts,
        });
    }

    const access = isPersonalCreatorPost
      ? await validatePersonalSchedulingAccess({
        userId: req.user._id,
        socialAccountIds,
        campaignChannelIds,
        channelTargets,
        mediaIds,
      })
      : await validateSchedulingAccess({
        campaignId,
        socialAccountIds,
        campaignChannelIds,
        channelTargets,
        mediaIds,
        allowDisconnectedAccounts: scheduleMode === 'manual',
      });
    if (!access.ok) {
      return res.status(400).json({ message: access.message });
    }

    if (!postCaption && mediaIds?.[0]) {
      const mediaItem = await Media.findOne({
        _id: mediaIds[0],
        ...(isPersonalCreatorPost
          ? { userId: req.user._id, scope: 'personal', campaignId: null }
          : { campaignId }),
      }).select('caption');
      postCaption = mediaItem?.caption || '';
    }

    const targets = normalizeChannelTargets({ channelTargets, socialAccountIds, campaignChannelIds });
    const targetPlatforms = await getTargetPlatforms(targets);
    if (scheduleMode !== 'manual' && targetPlatforms.has('youtube')) {
      const mediaItems = await Media.find({ _id: { $in: idsToStrings(mediaIds) } }).select('type').lean();
      const youtubeError = validateYoutubePublishingSpecifics({
        youtube: platformSpecifics?.youtube,
        mediaTypes: mediaItems.map((item) => item.type),
      });
      if (youtubeError) return res.status(400).json({ message: youtubeError });
    }
    const posts = [];

    for (const target of targets) {
      const post = await ScheduledPost.create({
        userId: req.user._id,
        ...(campaignId ? { campaignId } : {}),
        socialAccountIds: target.socialAccountId ? [target.socialAccountId] : [],
        campaignChannelIds: target.campaignChannelId ? [target.campaignChannelId] : [],
        mediaIds,
        caption: postCaption,
        scheduledAt: scheduledDate,
        scheduleMode,
        status: getInitialStatusForMode(scheduleMode),
        platformSpecifics: withPostCaption(platformSpecifics, postCaption, platformSpecifics?.type || 'reels'),
      });
      if (shouldQueuePost(post)) {
        await addPostToQueue(post);
      }
      posts.push(post);
    }

    res.status(201).json(posts.length === 1
      ? posts[0]
      : {
        message: `Successfully scheduled ${posts.length} posts.`,
        postsCount: posts.length,
        posts,
      });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Bulk Schedule posts sequentially
// @route   POST /api/scheduler/bulk
// @access  Private (Owner, Admin, Editor)
router.post('/bulk', protect, authorize('owner', 'admin', 'editor'), async (req, res) => {
  const { socialAccountIds, campaignChannelIds, channelTargets, mediaIds, caption, startDate, intervalHours, type, platformSpecifics } = req.body;
  const scheduleMode = normalizeScheduleMode(req.body.scheduleMode);
  const targets = normalizeChannelTargets({ channelTargets, socialAccountIds, campaignChannelIds });

  if (targets.length === 0 || !mediaIds || mediaIds.length === 0) {
    return res.status(400).json({ message: 'Must select publishing channels and at least one media file' });
  }

  try {
    const isConnected = getDBStatus();
    const campaignId = requireCampaignId(req, res);
    if (!campaignId) return;
    const baseDate = new Date(startDate || Date.now());
    const intervalMs = (parseFloat(intervalHours) || 2) * 60 * 60 * 1000;
    const createdPosts = [];
    const mediaCaptionMap = new Map();

    if (isConnected) {
      const access = await validateSchedulingAccess({
        campaignId,
        socialAccountIds,
        campaignChannelIds,
        channelTargets,
        mediaIds,
        allowDisconnectedAccounts: scheduleMode === 'manual',
      });
      if (!access.ok) {
        return res.status(400).json({ message: access.message });
      }

      const mediaItems = await Media.find({
        _id: { $in: idsToStrings(mediaIds) },
        campaignId,
      }).select('_id caption');

      mediaItems.forEach((mediaItem) => {
        mediaCaptionMap.set(String(mediaItem._id), mediaItem.caption || '');
      });
    } else {
      mockStore.media.forEach((mediaItem) => {
        mediaCaptionMap.set(String(mediaItem._id), mediaItem.caption || '');
      });
    }

    // For bulk scheduling: we loop through the publishing channels, and for each channel
    // we sequence the media files with the specified hour gap.
    // e.g. 5 accounts, 50 reels = 250 scheduled posts
    let index = 0;
    for (const target of targets) {
      let currentScheduleTime = new Date(baseDate.getTime());
      
      for (const mediaId of mediaIds) {
        const scheduledTime = new Date(currentScheduleTime.getTime());
        const mediaCaption = mediaCaptionMap.get(String(mediaId)) || '';
        const postCaption = mediaCaption || caption || '';
        const postPlatformSpecifics = withPostCaption(platformSpecifics, postCaption, type);
        
        if (!isConnected) {
          const newPost = {
            _id: `sp_bulk_${Date.now()}_${index++}`,
            socialAccountIds: target.socialAccountId ? [target.socialAccountId] : [],
            campaignChannelIds: target.campaignChannelId ? [target.campaignChannelId] : [],
            mediaIds: [mediaId],
            caption: postCaption,
            scheduledAt: scheduledTime,
            scheduleMode,
            status: getInitialStatusForMode(scheduleMode),
            platformSpecifics: postPlatformSpecifics,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          mockStore.scheduledPosts.push(newPost);
          createdPosts.push(newPost);
        } else {
          const post = await ScheduledPost.create({
            userId: req.user._id,
            campaignId,
            socialAccountIds: target.socialAccountId ? [target.socialAccountId] : [],
            campaignChannelIds: target.campaignChannelId ? [target.campaignChannelId] : [],
            mediaIds: [mediaId],
            caption: postCaption,
            scheduledAt: scheduledTime,
            scheduleMode,
            status: getInitialStatusForMode(scheduleMode),
            platformSpecifics: postPlatformSpecifics,
          });
          if (shouldQueuePost(post)) {
            await addPostToQueue(post);
          }
          createdPosts.push(post);
        }

        // Increment schedule time for next media file on this account
        currentScheduleTime = new Date(currentScheduleTime.getTime() + intervalMs);
      }
    }

    res.status(201).json({
      message: `Successfully scheduled ${createdPosts.length} posts.`,
      postsCount: createdPosts.length,
      posts: createdPosts
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Bulk schedule carousel sets sequentially
// @route   POST /api/scheduler/carousels
// @access  Private (Owner, Admin, Editor)
router.post('/carousels', protect, authorize('owner', 'admin', 'editor'), async (req, res) => {
  const { socialAccountIds, campaignChannelIds, channelTargets, carouselSetIds, caption, startDate, intervalHours, platformSpecifics } = req.body;
  const scheduleMode = normalizeScheduleMode(req.body.scheduleMode);
  const targets = normalizeChannelTargets({ channelTargets, socialAccountIds, campaignChannelIds });

  if (targets.length === 0 || !carouselSetIds || carouselSetIds.length === 0) {
    return res.status(400).json({ message: 'Must select publishing channels and at least one carousel set' });
  }

  try {
    const isConnected = getDBStatus();
    const campaignId = requireCampaignId(req, res);
    if (!campaignId) return;
    const baseDate = new Date(startDate || Date.now());
    const intervalMs = (parseFloat(intervalHours) || 2) * 60 * 60 * 1000;
    const accountIds = getUniqueIds(socialAccountIds);
    const channelIds = getUniqueIds(campaignChannelIds);
    const setIds = getUniqueIds(carouselSetIds);
    const createdPosts = [];

    if (!isConnected) {
      let index = 0;
      for (const target of targets) {
        let currentScheduleTime = new Date(baseDate.getTime());
        for (const setId of setIds) {
          const folder = mockStore.folders.find(f => String(f._id) === String(setId));
          const folderMedia = mockStore.media.filter(m => String(m.folderId) === String(setId));
          const orderedIds = (folder?.carouselOrder || []).filter(mediaId => folderMedia.some(m => String(m._id) === String(mediaId)));
          const unorderedIds = folderMedia.map(m => m._id).filter(mediaId => !orderedIds.includes(mediaId));
          const mediaIds = [...orderedIds, ...unorderedIds];
          if (mediaIds.length === 0) continue;

          const postCaption = folder?.carouselCaption || caption || '';
          const post = {
            _id: `sp_carousel_${Date.now()}_${index++}`,
            socialAccountIds: target.socialAccountId ? [target.socialAccountId] : [],
            campaignChannelIds: target.campaignChannelId ? [target.campaignChannelId] : [],
            mediaIds,
            caption: postCaption,
            scheduledAt: new Date(currentScheduleTime.getTime()),
            scheduleMode,
            status: getInitialStatusForMode(scheduleMode),
            platformSpecifics: {
              ...(platformSpecifics || {}),
              type: 'carousel',
              carouselSetId: setId,
              carouselSetName: folder?.name || 'Carousel Set',
              carouselOrder: mediaIds,
            },
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          mockStore.scheduledPosts.push(post);
          createdPosts.push(post);
          currentScheduleTime = new Date(currentScheduleTime.getTime() + intervalMs);
        }
      }

      return res.status(201).json({
        message: `Successfully scheduled ${createdPosts.length} carousel posts.`,
        postsCount: createdPosts.length,
        posts: createdPosts,
      });
    }

    if (scheduleMode === 'manual') {
      if (channelIds.length > 0) {
        const channels = await CampaignChannel.find({
          _id: { $in: channelIds },
          campaignId,
        }).select('_id status socialAccountId assignedHandlerEmail assignedHandlerUserId').lean();
        if (channels.length !== channelIds.length) {
          return res.status(400).json({ message: 'One or more selected channels are not assigned to this campaign.' });
        }
        const unusableManualChannel = channels.some((channel) => (
          channel.status !== 'verified'
          && !channel.socialAccountId
          && !channel.assignedHandlerEmail
          && !channel.assignedHandlerUserId
        ));
        if (unusableManualChannel) {
          return res.status(400).json({ message: 'Assign a handler email before scheduling an unverified channel manually.' });
        }
      }
      const selectedAccounts = await SocialAccount.find({ _id: { $in: accountIds } })
        .select('_id platform username name accountId')
        .lean();
      const assignedChannels = await CampaignChannel.find({ campaignId })
        .select('platform normalizedHandle')
        .lean();
      const assignedKeys = new Set(
        assignedChannels.map((channel) => `${channel.platform}:${normalizeChannelHandle(channel.normalizedHandle)}`)
      );
      const allAccountsAssigned = accountIds.length === 0 || (selectedAccounts.length === accountIds.length && selectedAccounts.every((account) => (
        getAccountMatchHandles(account).some((handle) => assignedKeys.has(`${account.platform}:${handle}`))
      )));
      if (!allAccountsAssigned) {
        return res.status(400).json({ message: 'One or more selected channels are not assigned to this campaign.' });
      }
    } else {
      if (accountIds.length === 0) {
        return res.status(400).json({ message: 'One or more selected publishing channels are not connected.' });
      }
      const channelAccess = await CampaignChannel.find({
        campaignId,
        status: 'verified',
        socialAccountId: { $in: accountIds },
      }).select('socialAccountId');
      const verifiedAccountIds = new Set(channelAccess.map((channel) => String(channel.socialAccountId)));
      if (!accountIds.every((accountId) => verifiedAccountIds.has(String(accountId)))) {
        return res.status(400).json({ message: 'One or more selected publishing channels are not connected.' });
      }
    }

    const folders = await Folder.find({
      _id: { $in: setIds },
      campaignId,
      kind: 'carousel_set',
    }).lean();
    if (folders.length !== setIds.length) {
      return res.status(400).json({ message: 'One or more carousel sets were not found.' });
    }

    const mediaItems = await Media.find({
      campaignId,
      folderId: { $in: setIds },
      type: { $in: ['image', 'video'] },
    }).select('_id folderId createdAt');
    const mediaByFolder = new Map();
    mediaItems.forEach((item) => {
      const folderId = String(item.folderId);
      if (!mediaByFolder.has(folderId)) mediaByFolder.set(folderId, []);
      mediaByFolder.get(folderId).push(item);
    });

    for (const target of targets) {
      let currentScheduleTime = new Date(baseDate.getTime());

      for (const setId of setIds) {
        const folder = folders.find(f => String(f._id) === String(setId));
        const folderMedia = mediaByFolder.get(String(setId)) || [];
        const mediaIdSet = new Set(folderMedia.map(item => String(item._id)));
        const orderedIds = (folder.carouselOrder || [])
          .map(id => String(id))
          .filter(mediaId => mediaIdSet.has(mediaId));
        const unorderedIds = folderMedia
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
          .map(item => String(item._id))
          .filter(mediaId => !orderedIds.includes(mediaId));
        const mediaIds = [...orderedIds, ...unorderedIds];

        if (mediaIds.length === 0) {
          return res.status(400).json({ message: `${folder.name} has no supported carousel slides.` });
        }

        const postCaption = folder.carouselCaption || caption || '';
        const postPlatformSpecifics = withPostCaption({
          ...(platformSpecifics || {}),
          type: 'carousel',
          carouselSetId: folder._id,
          carouselSetName: folder.name,
          carouselOrder: mediaIds,
        }, postCaption, 'carousel');

        const post = await ScheduledPost.create({
          userId: req.user._id,
          campaignId,
          socialAccountIds: target.socialAccountId ? [target.socialAccountId] : [],
          campaignChannelIds: target.campaignChannelId ? [target.campaignChannelId] : [],
          mediaIds,
          caption: postCaption,
          scheduledAt: new Date(currentScheduleTime.getTime()),
          scheduleMode,
          status: getInitialStatusForMode(scheduleMode),
          platformSpecifics: postPlatformSpecifics,
        });
        if (shouldQueuePost(post)) {
          await addPostToQueue(post);
        }
        createdPosts.push(post);
        currentScheduleTime = new Date(currentScheduleTime.getTime() + intervalMs);
      }
    }

    res.status(201).json({
      message: `Successfully scheduled ${createdPosts.length} carousel posts.`,
      postsCount: createdPosts.length,
      posts: createdPosts,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Mark creator access/download on a manual or hybrid post
// @route   POST /api/scheduler/:id/downloaded
// @access  Private
router.post('/:id/downloaded', protect, resolveHandlerPreview, async (req, res) => {
  const { id } = req.params;

  try {
    const isConnected = getDBStatus();
    if (!isConnected) {
      const post = mockStore.scheduledPosts.find(p => p._id === id);
      if (!post) return res.status(404).json({ message: 'Post not found' });
      post.manualDownloadedAt = new Date();
      post.manualAutoCheckedAt = null;
      post.manualAutoCheckCount = 0;
      post.manualAutoCheckError = '';
      post.manualVerificationStatus = 'pending';
      post.manualVerificationError = '';
      if (post.status === 'manual_ready') post.status = 'downloaded';
      post.updatedAt = new Date();
      return res.status(200).json(post);
    }

    const post = await ScheduledPost.findById(id)
      .populate('socialAccountIds')
      .populate('campaignChannelIds')
      .populate('mediaIds');
    if (!post) return res.status(404).json({ message: 'Post not found' });
    if (!['manual', 'hybrid'].includes(post.scheduleMode || 'auto')) {
      return res.status(400).json({ message: 'Only manual or hybrid posts can be downloaded by creators.' });
    }
    if (!(await canAccessManualPost(post, req.user))) {
      return res.status(403).json({ message: 'Access denied for this scheduled post.' });
    }
    if (terminalManualStatuses.has(post.status)) {
      return res.status(400).json({ message: 'This post is already complete or cancelled.' });
    }
    const cooldown = await getManualPostCooldown(post);
    const hasCooldownBypass = Boolean(
      post.cooldownBypassGrantedAt && !post.cooldownBypassUsedAt
    );
    if (cooldown && !hasCooldownBypass) {
      return res.status(429).json({
        message: 'Please wait 6 hours between posts on this account.',
        cooldown,
      });
    }

    post.manualDownloadedAt = new Date();
    post.manualAutoCheckedAt = null;
    post.manualAutoCheckCount = 0;
    post.manualAutoCheckError = '';
    post.manualVerificationStatus = 'pending';
    post.manualVerificationError = '';
    if (cooldown && hasCooldownBypass) {
      post.cooldownBypassUsedAt = new Date();
    }
    if (post.status === 'manual_ready') post.status = 'downloaded';
    await post.save();

    res.status(200).json(post);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Return a downloaded manual/hybrid post to share-ready state
// @route   POST /api/scheduler/:id/not-posted
// @access  Private
router.post('/:id/not-posted', protect, resolveHandlerPreview, async (req, res) => {
  const { id } = req.params;

  try {
    const isConnected = getDBStatus();
    if (!isConnected) {
      const post = mockStore.scheduledPosts.find(p => p._id === id);
      if (!post) return res.status(404).json({ message: 'Post not found' });
      if (!['manual', 'hybrid'].includes(post.scheduleMode || 'auto')) {
        return res.status(400).json({ message: 'Only manual or hybrid posts can be marked as not posted.' });
      }
      if (post.status === 'posted_manual' && post.scheduleMode !== 'manual') {
        return res.status(400).json({ message: 'Only posts using manual scheduling can be returned from Posted Manually.' });
      }
      if (['published', 'published_auto', 'cancelled'].includes(post.status)) {
        return res.status(400).json({ message: 'This post is already complete or cancelled.' });
      }
      post.manualDownloadedAt = null;
      post.manualPostedAt = null;
      post.manualConfirmedAt = null;
      post.manualPostUrl = '';
      post.manualAutoCheckedAt = null;
      post.manualAutoCheckCount = 0;
      post.manualAutoCheckError = '';
      post.manualVerificationStatus = null;
      post.manualVerificationError = '';
      post.postedByUserId = null;
      post.publishSource = null;
      post.status = getInitialStatusForMode(post.scheduleMode || 'auto');
      post.updatedAt = new Date();
      return res.status(200).json(post);
    }

    const post = await ScheduledPost.findById(id)
      .populate('socialAccountIds')
      .populate('campaignChannelIds')
      .populate('mediaIds');
    if (!post) return res.status(404).json({ message: 'Post not found' });
    if (!['manual', 'hybrid'].includes(post.scheduleMode || 'auto')) {
      return res.status(400).json({ message: 'Only manual or hybrid posts can be marked as not posted.' });
    }
    if (post.status === 'posted_manual' && post.scheduleMode !== 'manual') {
      return res.status(400).json({ message: 'Only posts using manual scheduling can be returned from Posted Manually.' });
    }
    if (!(await canAccessManualPost(post, req.user))) {
      return res.status(403).json({ message: 'Access denied for this scheduled post.' });
    }
    if (['published', 'published_auto', 'cancelled'].includes(post.status)) {
      return res.status(400).json({ message: 'This post is already complete or cancelled.' });
    }

    post.manualDownloadedAt = null;
    post.manualPostedAt = null;
    post.manualConfirmedAt = null;
    post.manualPostUrl = '';
    post.manualAutoCheckedAt = null;
    post.manualAutoCheckCount = 0;
    post.manualAutoCheckError = '';
    post.manualVerificationStatus = null;
    post.manualVerificationError = '';
    post.postedByUserId = null;
    post.publishSource = null;
    post.status = getInitialStatusForMode(post.scheduleMode || 'auto');
    await post.save();
    await syncPostInQueue(post);

    res.status(200).json(post);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Mark a manual/hybrid post as posted by the creator
// @route   POST /api/scheduler/:id/manual-posted
// @access  Private
router.post('/:id/manual-posted', protect, resolveHandlerPreview, async (req, res) => {
  const { id } = req.params;
  const { manualPostUrl = '' } = req.body || {};

  try {
    const isConnected = getDBStatus();
    if (!isConnected) {
      const post = mockStore.scheduledPosts.find(p => p._id === id);
      if (!post) return res.status(404).json({ message: 'Post not found' });
      post.status = 'posted_manual';
      post.publishSource = 'creator';
      post.manualPostedAt = new Date();
      post.manualConfirmedAt = new Date();
      post.manualPostUrl = manualPostUrl;
      post.postedByUserId = req.user._id;
      post.updatedAt = new Date();
      return res.status(200).json(post);
    }

    const post = await ScheduledPost.findById(id)
      .populate('socialAccountIds')
      .populate('campaignChannelIds')
      .populate('mediaIds');
    if (!post) return res.status(404).json({ message: 'Post not found' });
    if (!['manual', 'hybrid'].includes(post.scheduleMode || 'auto')) {
      return res.status(400).json({ message: 'Only manual or hybrid posts can be marked as manually posted.' });
    }
    if (!(await canAccessManualPost(post, req.user))) {
      return res.status(403).json({ message: 'Access denied for this scheduled post.' });
    }
    if (['posted_manual', 'published', 'published_auto'].includes(post.status)) {
      return res.status(200).json(post);
    }

    if (!post.manualDownloadedAt) {
      post.manualDownloadedAt = new Date();
      post.manualAutoCheckedAt = null;
      post.manualAutoCheckCount = 0;
      post.manualAutoCheckError = '';
      post.manualVerificationStatus = 'pending';
      post.manualVerificationError = '';
      if (post.status === 'manual_ready') post.status = 'downloaded';
      await post.save();
    }

    const verificationStart = getManualPostVerificationStart(post);
    const verification = await syncRecentFeedForManualPost(post, { verificationStart });
  

    if (verification.accountsChecked.length > 0 && verification.matchingPosts.length === 0) {
      post.manualVerificationStatus = 'pending';
      post.manualVerificationError = 'No live post was detected after this video was downloaded.';
      await post.save();
      return res.status(409).json({
        message: 'No live post was detected after this video was downloaded. Post it first, then tap Mark Posted again.',
        verification: {
          manualDownloadedAt: post.manualDownloadedAt,
          checkedFrom: verificationStart,
          accountsChecked: verification.accountsChecked,
          syncedCount: verification.syncedPosts.length,
          errors: verification.errors,
        },
      });
    }

    await markManualPostAsPosted(post, req.user, {
      manualPostUrl,
      postedAt: getLatestVerifiedPublishedAt(verification.matchingPosts),
      verificationStatus: verification.accountsChecked.length > 0 ? 'verified' : 'not_required',
    });

    res.status(200).json(post);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Confirm a manual post and advance without provider verification
// @route   POST /api/scheduler/:id/manual-posted-override
// @access  Private
router.post('/:id/manual-posted-override', protect, resolveHandlerPreview, async (req, res) => {
  try {
    if (!getDBStatus()) {
      return res.status(503).json({ message: 'Database disconnected.' });
    }

    const post = await ScheduledPost.findById(req.params.id)
      .populate('socialAccountIds')
      .populate('campaignChannelIds')
      .populate('mediaIds');
    if (!post) return res.status(404).json({ message: 'Post not found' });
    if (!['manual', 'hybrid'].includes(post.scheduleMode || 'auto')) {
      return res.status(400).json({ message: 'Only manual or hybrid posts can use manual confirmation.' });
    }
    if (!(await canAccessManualPost(post, req.user))) {
      return res.status(403).json({ message: 'Access denied for this scheduled post.' });
    }
    if (['posted_manual', 'published', 'published_auto'].includes(post.status)) {
      return res.status(200).json(post);
    }
    const canConfirmFromQueue = req.body?.queueManagementOverride === true
      && ['owner', 'admin', 'editor'].includes(req.user?.role);
    if (!post.manualDownloadedAt && !canConfirmFromQueue) {
      return res.status(400).json({ message: 'Share or download this post before confirming it manually.' });
    }

    await markManualPostAsPosted(post, req.user, {
      verificationStatus: 'manual_override',
      verificationError: post.manualVerificationError || 'Provider verification was bypassed by the handler.',
    });
    res.status(200).json(post);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Allow one scheduled post to bypass an active six-hour cooldown
// @route   POST /api/scheduler/:id/cooldown-bypass
// @access  Private
router.post('/:id/cooldown-bypass', protect, resolveHandlerPreview, async (req, res) => {
  try {
    if (!getDBStatus()) {
      return res.status(503).json({ message: 'Database disconnected.' });
    }

    const post = await ScheduledPost.findById(req.params.id)
      .populate('socialAccountIds')
      .populate('campaignChannelIds')
      .populate('mediaIds');
    if (!post) return res.status(404).json({ message: 'Post not found' });
    if (!['manual', 'hybrid'].includes(post.scheduleMode || 'auto')) {
      return res.status(400).json({ message: 'Only manual or hybrid posts can bypass the cooldown.' });
    }
    if (!(await canAccessManualPost(post, req.user))) {
      return res.status(403).json({ message: 'Access denied for this scheduled post.' });
    }
    if (terminalManualStatuses.has(post.status)) {
      return res.status(400).json({ message: 'This post is already complete or cancelled.' });
    }
    if (post.cooldownBypassUsedAt) {
      return res.status(409).json({ message: 'The one-time cooldown bypass for this post was already used.' });
    }

    const cooldown = await getManualPostCooldown(post);
    if (!cooldown) {
      return res.status(409).json({ message: 'This post does not currently have an active cooldown.' });
    }

    post.cooldownBypassGrantedAt = new Date();
    post.cooldownBypassGrantedByUserId = req.user._id;
    await post.save();
    res.status(200).json(post);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Return a hybrid post back to automatic publishing
// @route   POST /api/scheduler/:id/return-to-auto
// @access  Private (Owner, Admin, Editor)
router.post('/:id/return-to-auto', protect, authorize('owner', 'admin', 'editor'), async (req, res) => {
  const { id } = req.params;

  try {
    const isConnected = getDBStatus();
    if (!isConnected) {
      const post = mockStore.scheduledPosts.find(p => p._id === id);
      if (!post) return res.status(404).json({ message: 'Post not found' });
      post.scheduleMode = 'hybrid';
      post.status = 'scheduled';
      post.publishSource = null;
      post.manualPostedAt = null;
      post.manualConfirmedAt = null;
      post.manualPostUrl = '';
      post.postedByUserId = null;
      post.updatedAt = new Date();
      return res.status(200).json(post);
    }

    const campaignId = requireCampaignId(req, res);
    if (!campaignId) return;
    const post = await ScheduledPost.findOne({ _id: id, campaignId });
    if (!post) return res.status(404).json({ message: 'Post not found' });
    if (post.scheduleMode !== 'hybrid') {
      return res.status(400).json({ message: 'Only hybrid posts can be returned to automatic publishing.' });
    }

    post.status = 'scheduled';
    post.publishSource = null;
    post.manualPostedAt = null;
    post.manualConfirmedAt = null;
    post.manualPostUrl = '';
    post.postedByUserId = null;
    await post.save();
    await removePostFromQueue(post._id);
    await addPostToQueue(post);

    const populated = await ScheduledPost.findOne({ _id: id, campaignId })
      .populate('socialAccountIds')
      .populate('campaignChannelIds')
      .populate('mediaIds');
    res.status(200).json(populated);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Atomically update multiple editable queue posts
// @route   POST /api/scheduler/queue/bulk-update
// @access  Private (Owner, Admin, Editor)
router.post('/queue/bulk-update', protect, authorize('owner', 'admin', 'editor'), async (req, res) => {
  try {
    const campaignId = requireCampaignId(req, res);
    if (!campaignId) return;

    const updates = Array.isArray(req.body?.updates) ? req.body.updates : [];
    if (updates.length === 0 || updates.length > 100) {
      return res.status(400).json({ message: 'Provide between 1 and 100 queue updates.' });
    }

    const postIds = updates.map((update) => String(update?.id || '')).filter(Boolean);
    if (postIds.length !== updates.length || new Set(postIds).size !== postIds.length) {
      return res.status(400).json({ message: 'Each queue update must have a unique post ID.' });
    }

    const isConnected = getDBStatus();
    if (!isConnected) {
      const postsById = new Map(mockStore.scheduledPosts.map((post) => [String(post._id), post]));
      const prepared = updates.map((update) => {
        const post = postsById.get(String(update.id));
        if (!post) throw createHttpError(404, 'One or more queue posts were not found.');
        if (!editableQueueStatuses.has(post.status)) {
          throw createHttpError(409, 'A selected post is already publishing or is no longer editable.');
        }
        return { post, patch: normalizeQueuePatch(post, update.patch) };
      });
      prepared.forEach(({ post, patch }) => {
        Object.assign(post, patch, { updatedAt: new Date() });
      });
      return res.status(200).json({ posts: prepared.map(({ post }) => post), queueSyncPending: false });
    }

    const posts = await ScheduledPost.find({ _id: { $in: postIds }, campaignId });
    if (posts.length !== postIds.length) {
      return res.status(404).json({ message: 'One or more queue posts were not found in this campaign.' });
    }

    const postsById = new Map(posts.map((post) => [String(post._id), post]));
    const prepared = updates.map((update) => {
      const post = postsById.get(String(update.id));
      if (!editableQueueStatuses.has(post.status)) {
        throw createHttpError(409, 'A selected post is already publishing or is no longer editable.');
      }
      return { post, patch: normalizeQueuePatch(post, update.patch) };
    });

    await Promise.all(prepared.map(({ post }) => assertPostQueueEditable(post)));

    const applyBulkUpdates = async (session = null) => {
      const query = ScheduledPost.find({
        _id: { $in: postIds },
        campaignId,
      });
      if (session) query.session(session);
      const transactionalPosts = await query;
      if (transactionalPosts.length !== postIds.length) {
        throw createHttpError(409, 'The queue changed while it was being edited. Refresh and try again.');
      }

      const transactionalById = new Map(
        transactionalPosts.map((post) => [String(post._id), post])
      );
      for (const update of updates) {
        const post = transactionalById.get(String(update.id));
        if (!editableQueueStatuses.has(post.status)) {
          throw createHttpError(409, 'A selected post started publishing while the queue was being edited.');
        }
        Object.assign(post, normalizeQueuePatch(post, update.patch));
        await post.save(session ? { session } : undefined);
      }
    };

    const session = await ScheduledPost.db.startSession();
    try {
      await session.withTransaction(async () => applyBulkUpdates(session));
    } catch (txError) {
      const msg = String(txError?.message || '');
      if (msg.includes('Transaction numbers are only allowed on a replica set member or mongos') || txError?.code === 20) {
        await applyBulkUpdates(null);
      } else {
        throw txError;
      }
    } finally {
      await session.endSession();
    }

    const savedPosts = await ScheduledPost.find({ _id: { $in: postIds }, campaignId });
    const queueResults = await Promise.allSettled(savedPosts.map((post) => syncPostInQueue(post)));
    const queueSyncPending = queueResults.some((result) => result.status === 'rejected');
    if (queueSyncPending) {
      console.error('One or more bulk queue updates are waiting for queue reconciliation.');
    }

    const populatedPosts = await populateSchedulerPostList(
      ScheduledPost.find({ _id: { $in: postIds }, campaignId })
    );
    res.status(200).json({ posts: populatedPosts, queueSyncPending });
  } catch (error) {
    const statusCode = error.code === 'PUBLISH_JOB_ACTIVE' ? 409 : (error.statusCode || 500);
    res.status(statusCode).json({ message: error.message });
  }
});

// @desc    Update/Reschedule a post (supports Drag & Drop)
// @route   PUT /api/scheduler/:id
// @access  Private (Owner, Admin, Editor)
router.put('/:id', protect, authorize('owner', 'admin', 'editor'), async (req, res) => {
  const { id } = req.params;
  const { scheduledAt, caption, mediaIds, socialAccountIds, platformSpecifics, status } = req.body;
  const nextScheduleMode = req.body.scheduleMode === undefined ? null : normalizeScheduleMode(req.body.scheduleMode);
  const parsedScheduledAt = scheduledAt === undefined ? null : new Date(scheduledAt);

  if (
    scheduledAt !== undefined
    && (scheduledAt === null || scheduledAt === '' || Number.isNaN(parsedScheduledAt.getTime()))
  ) {
    return res.status(400).json({ message: 'Choose a valid scheduled date and time.' });
  }

  try {
    const isConnected = getDBStatus();
    const campaignId = requireCampaignId(req, res);
    if (!campaignId) return;

    if (!isConnected) {
      const post = mockStore.scheduledPosts.find(p => p._id === id);
      if (!post) {
        return res.status(404).json({ message: 'Post not found' });
      }

      if (post.status === 'publishing') {
        return res.status(409).json({ message: 'This post is already publishing and can no longer be edited.' });
      }

      if (parsedScheduledAt) post.scheduledAt = parsedScheduledAt;
      if (caption !== undefined) post.caption = caption;
      if (mediaIds) post.mediaIds = mediaIds;
      if (socialAccountIds) post.socialAccountIds = socialAccountIds;
      if (platformSpecifics) post.platformSpecifics = platformSpecifics;
      if (nextScheduleMode) post.scheduleMode = nextScheduleMode;
      if (status) post.status = status;
      if (nextScheduleMode && !status) post.status = getInitialStatusForMode(nextScheduleMode);
      post.updatedAt = new Date();

      return res.status(200).json(post);
    }

    const post = await ScheduledPost.findOne({ _id: id, campaignId });
    if (!post) {
      return res.status(404).json({ message: 'Post not found' });
    }

    await assertPostQueueEditable(post);

    if (mediaIds || socialAccountIds) {
      const access = await validateSchedulingAccess({
        campaignId,
        socialAccountIds: socialAccountIds || post.socialAccountIds,
        mediaIds: mediaIds || post.mediaIds,
        requireEveryAccount: true,
      });
      if (!access.ok) {
        return res.status(400).json({ message: access.message });
      }
    }

    if (parsedScheduledAt) post.scheduledAt = parsedScheduledAt;
    if (caption !== undefined) post.caption = caption;
    if (mediaIds) post.mediaIds = mediaIds;
    if (socialAccountIds) post.socialAccountIds = socialAccountIds;
    if (platformSpecifics) post.platformSpecifics = platformSpecifics;
    if (nextScheduleMode) post.scheduleMode = nextScheduleMode;
    if (status) post.status = status;
    if (nextScheduleMode && !status) post.status = getInitialStatusForMode(nextScheduleMode);
    
    await post.save();

    let queueSyncPending = false;
    try {
      await syncPostInQueue(post);
    } catch (queueError) {
      queueSyncPending = true;
      console.error(`Queue sync deferred for post ${post._id}:`, queueError.message);
    }
    
    const populated = await ScheduledPost.findOne({ _id: id, campaignId })
      .populate('socialAccountIds')
      .populate('campaignChannelIds')
      .populate('mediaIds');
      
    if (queueSyncPending) res.set('X-Queue-Sync-Pending', 'true');
    res.status(200).json(populated);
  } catch (error) {
    const statusCode = error.code === 'PUBLISH_JOB_ACTIVE' ? 409 : (error.statusCode || 500);
    res.status(statusCode).json({ message: error.message });
  }
});

// @desc    Delete/cancel active schedule queue for one account
// @route   DELETE /api/scheduler/queue/account/:accountId
// @access  Private (Owner, Admin, Editor)
router.delete('/queue/account/:accountId', protect, authorize('owner', 'admin', 'editor'), async (req, res) => {
  const { accountId } = req.params;
  const accountIds = splitQueryList(accountId);
  const accountIdSet = new Set(accountIds.map(String));

  try {
    const isConnected = getDBStatus();
    const campaignId = requireCampaignId(req, res);
    if (!campaignId) return;

    if (!isConnected) {
      const beforeCount = mockStore.scheduledPosts.length;
      const shouldDelete = (post) => (
        activeQueueStatuses.includes(post.status)
        && (
          idsToStrings(post.socialAccountIds).some((id) => accountIdSet.has(id))
          || idsToStrings(post.campaignChannelIds).some((id) => accountIdSet.has(id))
        )
      );
      mockStore.scheduledPosts = mockStore.scheduledPosts.filter((post) => !shouldDelete(post));
      return res.status(200).json({
        message: 'Account schedule queue removed successfully',
        deletedCount: beforeCount - mockStore.scheduledPosts.length,
      });
    }

    const query = {
      campaignId,
      status: { $in: activeQueueStatuses },
      $or: [
        { socialAccountIds: { $in: accountIds } },
        { campaignChannelIds: { $in: accountIds } },
      ],
    };

    const posts = await ScheduledPost.find(query).select('_id socialAccountIds campaignChannelIds');
    let deletedCount = 0;

    for (const post of posts) {
      const remainingSocialAccountIds = (post.socialAccountIds || []).filter((id) => !accountIdSet.has(String(id)));
      const remainingCampaignChannelIds = (post.campaignChannelIds || []).filter((id) => !accountIdSet.has(String(id)));
      if (remainingSocialAccountIds.length > 0 || remainingCampaignChannelIds.length > 0) {
        post.socialAccountIds = remainingSocialAccountIds;
        post.campaignChannelIds = remainingCampaignChannelIds;
        await post.save();
      } else {
        await removePostFromQueue(post._id);
        await ScheduledPost.deleteOne({ _id: post._id, campaignId });
        deletedCount += 1;
      }
    }

    res.status(200).json({
      message: 'Account schedule queue removed successfully',
      deletedCount,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Delete/Cancel a scheduled post
// @route   DELETE /api/scheduler/:id
// @access  Private (Owner, Admin, Editor)
router.delete('/:id', protect, resolveHandlerPreview, authorize('owner', 'admin', 'editor'), async (req, res) => {
  const { id } = req.params;

  try {
    const isConnected = getDBStatus();
    let campaignId = getActiveCampaignId(req);

    if (!isConnected) {
      const index = mockStore.scheduledPosts.findIndex(p => p._id === id);
      if (index === -1) {
        return res.status(404).json({ message: 'Post not found' });
      }
      if (!cancellablePostStatuses.has(mockStore.scheduledPosts[index].status)) {
        return res.status(409).json({ message: 'Only pending, paused, or manually posted queue records can be deleted.' });
      }
      mockStore.scheduledPosts.splice(index, 1);
      return res.status(200).json({ message: 'Scheduled post removed successfully' });
    }

    const post = campaignId
      ? await ScheduledPost.findOne({ _id: id, campaignId })
      : await ScheduledPost.findById(id);

    if (!post) {
      return res.status(404).json({ message: 'Post not found' });
    }
    if (!campaignId && req.user?.userType === 'account_handler'
      && String(post.userId || '') !== String(req.user._id)) {
      return res.status(403).json({ message: 'You can only cancel your own personal posts.' });
    }
    if (!cancellablePostStatuses.has(post.status)) {
      return res.status(409).json({ message: 'Only pending, paused, or manually posted queue records can be deleted.' });
    }

    await removePostFromQueue(post._id);
    await ScheduledPost.deleteOne({ _id: post._id });
    res.status(200).json({ message: 'Scheduled post removed successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Get today's live-post tracking for verified creator accounts
router.get('/creator/today-tracking', protect, resolveHandlerPreview, async (req, res) => {
  try {
    const isConnected = getDBStatus();
    if (!isConnected) {
      return res.status(200).json({ accounts: {} });
    }

    const now = new Date();
    const defaultStart = new Date(now);
    defaultStart.setHours(0, 0, 0, 0);
    const defaultEnd = new Date(now);
    defaultEnd.setHours(23, 59, 59, 999);
    const from = getDateBoundary(req.query.from, defaultStart);
    const to = getDateBoundary(req.query.to, defaultEnd);

    const handlerEmail = (req.user.email || '').trim().toLowerCase();
  

    const creatorAccounts = await SocialAccount.find({
      userId: req.user._id,
      isConnected: true,
    }).select('_id platform username name accountId').lean();
    const accountLookupPairs = creatorAccounts.flatMap((account) => (
      getAccountMatchHandles(account).map((handle) => ({
        platform: account.platform,
        handle,
      }))
    ));
    const creatorAccountIds = creatorAccounts.map((account) => account._id);
    const assignedChannels = await CampaignChannel.find({
      $or: [
        { assignedHandlerUserId: req.user._id },
        ...(handlerEmail ? [{ assignedHandlerEmail: handlerEmail }] : []),
        { socialAccountId: { $in: creatorAccountIds } },
        ...accountLookupPairs.map(({ platform, handle }) => ({
          platform,
          normalizedHandle: handle,
        })),
      ],
    }).select('socialAccountId status').lean();
  

    const accountIds = [
      ...new Set([
        ...creatorAccountIds.map((accountId) => String(accountId)),
        ...assignedChannels
          .map((channel) => channel.socialAccountId)
          .filter(Boolean)
          .map((accountId) => String(accountId)),
      ]),
    ];

    if (accountIds.length === 0) {
    
      return res.status(200).json({ accounts: {} });
    }

    const publishedPostQuery = {
      accountId: { $in: accountIds },
      publishedAt: { $gte: from, $lte: to },
    };
  

    const posts = await PublishedPost.find({
      accountId: { $in: accountIds },
      publishedAt: { $gte: from, $lte: to },
    })
      .select('accountId metaPostId platform content mediaUrl videoUrl mediaType facebookVideoId permalink publishedAt lastSyncedAt')
      .sort({ publishedAt: -1 })
      .lean();
    const cooldownStart = new Date(Date.now() - MANUAL_POST_COOLDOWN_MS);
    const recentPosts = await PublishedPost.find({
      accountId: { $in: accountIds },
      publishedAt: { $gte: cooldownStart, $lte: to },
    })
      .select('accountId platform publishedAt')
      .sort({ publishedAt: -1 })
      .lean();

    const postsByPlatform = posts.reduce((summary, post) => {
      const platform = post.platform || 'unknown';
      if (!summary[platform]) summary[platform] = [];
      summary[platform].push(summarizeTodayTrackingPost(post));
      return summary;
    }, {});
 

    const accounts = posts.reduce((summary, post) => {
      const accountId = String(post.accountId);
      if (!summary[accountId]) {
        summary[accountId] = {
          count: 0,
          lastPublishedAt: null,
          posts: [],
        };
      }

      summary[accountId].count += 1;
      if (!summary[accountId].lastPublishedAt) {
        summary[accountId].lastPublishedAt = post.publishedAt;
      }
      summary[accountId].posts.push({
        id: post.metaPostId,
        platform: post.platform,
        content: post.content || '',
        permalink: post.permalink || '',
        publishedAt: post.publishedAt,
        lastSyncedAt: post.lastSyncedAt,
      });
      return summary;
    }, {});

    recentPosts.forEach((post) => {
      const accountId = String(post.accountId);
      if (!accounts[accountId]) {
        accounts[accountId] = {
          count: 0,
          lastPublishedAt: post.publishedAt,
          posts: [],
        };
        return;
      }

      const currentLast = accounts[accountId].lastPublishedAt
        ? new Date(accounts[accountId].lastPublishedAt).getTime()
        : 0;
      const nextLast = post.publishedAt ? new Date(post.publishedAt).getTime() : 0;
      if (nextLast > currentLast) {
        accounts[accountId].lastPublishedAt = post.publishedAt;
      }
    });

    res.status(200).json({ accounts });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @desc    Get all scheduled posts assigned to this creator's accounts
router.get('/creator/posts', protect, resolveHandlerPreview, async (req, res) => {
  try {
    const isConnected = getDBStatus();
    if (!isConnected) {
      return res.status(200).json([]);
    }

    // 1. Find social accounts and manual channel assignments controlled by this handler
    const creatorAccounts = await SocialAccount.find({ userId: req.user._id }).select('_id').lean();
    const creatorAccountIds = creatorAccounts.map(acc => acc._id);
    const handlerEmail = (req.user.email || '').trim().toLowerCase();
    const assignedChannels = await CampaignChannel.find({
      $or: [
        { assignedHandlerUserId: req.user._id },
        ...(handlerEmail ? [{ assignedHandlerEmail: handlerEmail }] : []),
      ],
    }).select('_id socialAccountId').lean();
    const assignedChannelIds = assignedChannels.map((channel) => channel._id);
    const assignedSocialAccountIds = assignedChannels.map((c) => c.socialAccountId).filter(Boolean);

    const allCreatorAccountIds = [...creatorAccountIds, ...assignedSocialAccountIds];
    const allCreatorAccountIdSet = new Set(allCreatorAccountIds.map((id) => String(id)));
    const assignedChannelIdSet = new Set(assignedChannelIds.map((id) => String(id)));

    if (allCreatorAccountIds.length === 0 && assignedChannelIds.length === 0) {
      return res.status(200).json([]);
    }

    // 2. Find scheduled posts containing these accounts/channels, but only expose this handler's targets
    const posts = await ScheduledPost.find({
      $or: [
        { socialAccountIds: { $in: allCreatorAccountIds } },
        { campaignChannelIds: { $in: assignedChannelIds } },
      ],
    })
      .populate('socialAccountIds', 'name username platform avatarUrl isConnected tokenStatus userId')
      .populate({
        path: 'campaignChannelIds',
        populate: { path: 'socialAccountId', select: 'name username platform avatarUrl isConnected tokenStatus userId' },
      })
      .populate('mediaIds')
      .sort({ scheduledAt: 1 })
      .limit(500)
      .lean();

    res.status(200).json(posts.map((post) => ({
      ...post,
      socialAccountIds: (post.socialAccountIds || []).filter((account) => (
        allCreatorAccountIdSet.has(String(account?._id || account))
      )),
      campaignChannelIds: (post.campaignChannelIds || []).filter((channel) => (
        assignedChannelIdSet.has(String(channel?._id || channel))
      )),
    })));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

export default router;
