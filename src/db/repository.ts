import crypto from 'crypto';
import { Chess } from 'chess.js';
import { AccessToken } from 'livekit-server-sdk';
import { db } from './index.ts';
import {
  users,
  profilePictures,
  couplePairings,
  gameRecords,
  rooms,
  personalizedContent,
  dailyChallenges,
  seasons,
  seasonStandings,
  matchmakingQueue,
  coinTransactions,
  gameInvitations,
  coupleVoiceCalls,
  coupleTeamLobbies,
  chestOpenings,
  itemTransactions,
  xpTransactions,
  partyMatches,
} from './schema.ts';
import { eq, desc, or, and, ne } from 'drizzle-orm';
import {
  calculateLevelFromXp,
  clampCoinsToCapacity,
  MAX_COIN_CAPACITY,
  MAX_CUMULATIVE_XP,
  MAX_PLAYER_LEVEL,
} from '../lib/game-rules.ts';
import {
  ALL_ARCADE_GAMES,
  MULTIPLAYER_GAMES,
  PARTY_GAMES,
  getPartyPlacementXp,
  REWARD_SHOP_ITEMS,
  RENAME_CARD_COST_COINS,
  TROPHY_ROAD_MILESTONES,
  ARCADE_SKINS,
  ARCADE_BANNERS,
  getBannerById,
  ARCADE_KEYS,
  ARCADE_CHESTS,
  DUPLICATE_COSMETIC_COIN_PAYOUT,
  RANKED_SHIELD_DROP_RATES,
  isDirectCoinPurchaseAllowed,
  SkinRarity,
  parseTierCountMap,
  getRewardPoolForChest,
  ARCADE_CHALLENGE_CATALOG,
  getChallengePeriodWindow,
  DEFAULT_SEASONAL_BRACKET_CONFIG,
  computeDynamicSeasonalBracket,
  SeasonalBracketConfig,
} from '../lib/arcade-data.ts';
import { generateFreshGameSeed } from '../lib/game-randomizer.ts';

const ONLINE_HEARTBEAT_WINDOW_MS = 60_000;

export function isTimestampOnline(
  lastSeenAt: Date | string | null | undefined,
  presenceStatus?: string
): boolean {
  if (presenceStatus === 'offline') return false;
  if (!lastSeenAt) return false;
  const ts = typeof lastSeenAt === 'string' ? new Date(lastSeenAt).getTime() : lastSeenAt.getTime();
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts <= ONLINE_HEARTBEAT_WINDOW_MS;
}

const PASSWORD_SALT = 'her-little-arcade-v2-salt';
export const PERSISTENT_SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const TEMPORARY_SESSION_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours

export function hashPassword(rawPassword: string): string {
  return crypto
    .pbkdf2Sync(rawPassword, PASSWORD_SALT, 1000, 32, 'sha256')
    .toString('hex');
}

export function createSignedSessionToken(
  uid: string,
  email: string,
  keepSignedIn = true
): string {
  const iat = Date.now();
  const exp =
    iat + (keepSignedIn ? PERSISTENT_SESSION_DURATION_MS : TEMPORARY_SESSION_DURATION_MS);
  const payload = Buffer.from(
    JSON.stringify({ uid, email, iat, exp, keepSignedIn: Boolean(keepSignedIn) })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', PASSWORD_SALT)
    .update(payload)
    .digest('base64url');
  return `hla.${payload}.${sig}`;
}

export function verifySignedSessionToken(token: string): {
  uid: string;
  email: string;
  keepSignedIn: boolean;
  iat: number;
  exp: number;
} | null {
  if (!token || !token.startsWith('hla.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', PASSWORD_SALT)
    .update(payload)
    .digest('base64url');
  if (sig !== expectedSig) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (parsed && typeof parsed.uid === 'string' && typeof parsed.email === 'string') {
      const now = Date.now();
      const exp =
        typeof parsed.exp === 'number'
          ? parsed.exp
          : (Number(parsed.iat) || now) + PERSISTENT_SESSION_DURATION_MS;
      if (now > exp) {
        return null;
      }
      return {
        uid: parsed.uid,
        email: parsed.email,
        keepSignedIn: parsed.keepSignedIn !== false,
        iat: Number(parsed.iat) || now,
        exp,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function sanitizeUserRow(
  row: typeof users.$inferSelect,
  options?: { isOwner?: boolean }
) {
  const isOwner = options?.isOwner !== false;
  const online = isTimestampOnline(row.lastSeenAt, row.presenceStatus);
  const hasCompletedUsername = Boolean(
    row.usernameSetupCompleted &&
      row.username &&
      row.username.trim().length >= 3
  );
  let unlockedParsed: string[] = [];
  try {
    unlockedParsed = JSON.parse(row.unlockedItems || '[]');
  } catch {
    unlockedParsed = [];
  }
  if (!unlockedParsed.includes('skin-classic-notebook')) {
    unlockedParsed.push('skin-classic-notebook');
  }

  let unlockedBannersParsed: string[] = [];
  try {
    unlockedBannersParsed = JSON.parse(row.unlockedBannersJson || '["banner-sketchbook-grid"]');
  } catch {
    unlockedBannersParsed = ['banner-sketchbook-grid'];
  }
  if (!unlockedBannersParsed.includes('banner-sketchbook-grid')) {
    unlockedBannersParsed.push('banner-sketchbook-grid');
  }

  const chestInventoryParsed = parseTierCountMap(row.chestInventoryJson);
  const keyInventoryParsed = parseTierCountMap(row.keyInventoryJson);
  const levelInfo = calculateLevelFromXp(row.xp || 0);
  const safeCoins = Math.max(0, Math.min(MAX_COIN_CAPACITY, Number(row.coins) || 0));
  const safeShieldCards = Math.max(0, Number(row.shieldCards) || 0);
  const safeShieldArmed = Boolean(safeShieldCards > 0 && row.shieldCardArmed);
  const resolvedPhotoUrl = (row.customPhotoUrl || row.customAvatarUrl || '').trim();

  return {
    id: row.id,
    uid: row.uid,
    email: isOwner ? row.email : '',
    username: hasCompletedUsername ? row.username.trim() : '',
    usernameSetupCompleted: hasCompletedUsername,
    renameCards: isOwner ? (row.renameCards ?? 0) : 0,
    shieldCards: isOwner ? safeShieldCards : 0,
    shieldCardArmed: isOwner ? safeShieldArmed : false,
    emailVerified: row.emailVerified,
    avatar: row.avatar,
    customPhotoUrl: resolvedPhotoUrl,
    xp: levelInfo.clampedTotalXp,
    level: levelInfo.level,
    currentLevelXp: levelInfo.currentLevelXp,
    nextLevelXp: levelInfo.nextLevelXp,
    xpProgressPercent: levelInfo.progressPercent,
    isMaxLevel: levelInfo.isMaxLevel,
    maxLevel: MAX_PLAYER_LEVEL,
    coins: isOwner ? safeCoins : 0,
    maxCoinCapacity: MAX_COIN_CAPACITY,
    streak: row.streak,
    wins: row.wins,
    losses: row.losses,
    draws: row.draws,
    theme: row.theme,
    equippedSkin: row.equippedSkin || 'skin-classic-notebook',
    equippedBanner: row.equippedBanner || 'banner-sketchbook-grid',
    unlockedBanners: isOwner ? JSON.stringify(unlockedBannersParsed) : '[]',
    chestInventory: isOwner
      ? JSON.stringify(chestInventoryParsed)
      : '{"Common":0,"Uncommon":0,"Rare":0,"Epic":0,"Legendary":0}',
    keyInventory: isOwner
      ? JSON.stringify(keyInventoryParsed)
      : '{"Common":0,"Uncommon":0,"Rare":0,"Epic":0,"Legendary":0}',
    favoriteGames: isOwner ? row.favoriteGames : '[]',
    unlockedItems: isOwner ? JSON.stringify(unlockedParsed) : '[]',
    petState: isOwner ? row.petState : '{}',
    presenceStatus: online ? row.presenceStatus || 'online' : 'offline',
    activeRoomCode: row.activeRoomCode || '',
    isOnline: online,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
  };
}

export async function restoreAuthenticatedUserSession(
  uid: string,
  email: string,
  keepSignedIn = true
) {
  try {
    let rows = await db.select().from(users).where(eq(users.uid, uid));
    if (!rows.length && email) {
      rows = await db
        .select()
        .from(users)
        .where(eq(users.email, email.trim().toLowerCase()));
    }
    if (!rows.length) {
      return null;
    }

    const user = rows[0];
    let resolvedPhoto = (user.customPhotoUrl || user.customAvatarUrl || '').trim();
    if (!resolvedPhoto) {
      const picRows = await db
        .select()
        .from(profilePictures)
        .where(eq(profilePictures.userUid, user.uid));
      if (picRows[0]?.imageDataUrl) {
        resolvedPhoto = picRows[0].imageDataUrl;
      }
    }

    const updated = await db
      .update(users)
      .set({
        presenceStatus: 'online',
        lastSeenAt: new Date(),
        ...(resolvedPhoto && !user.customPhotoUrl
          ? { customPhotoUrl: resolvedPhoto, customAvatarUrl: resolvedPhoto }
          : {}),
      })
      .where(eq(users.uid, user.uid))
      .returning();

    const row = updated[0] || user;
    const refreshedToken = createSignedSessionToken(row.uid, row.email, keepSignedIn);
    return {
      profile: sanitizeUserRow(row, { isOwner: true }),
      sessionToken: refreshedToken,
      keepSignedIn,
    };
  } catch (error) {
    console.error('Database restoreAuthenticatedUserSession failed:', error);
    return null;
  }
}

export async function terminateAuthenticatedUserSession(uid: string) {
  try {
    if (!uid) return { loggedOut: true };
    await db
      .update(users)
      .set({
        presenceStatus: 'offline',
        lastSeenAt: new Date(Date.now() - 120_000),
      })
      .where(eq(users.uid, uid));
    return { loggedOut: true };
  } catch (error) {
    console.error('Database terminateAuthenticatedUserSession failed:', error);
    return { loggedOut: true };
  }
}

function generateRandomCode(length = 6): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

/* ============================================================================
   UNIQUE USERNAME VALIDATION, INITIAL SETUP & RENAME CARD SYSTEM
   ============================================================================ */

export function validateUsernameFormat(rawUsername: string): {
  valid: boolean;
  cleanUsername: string;
  reason: string;
} {
  const cleanUsername = (rawUsername || '').trim();
  if (cleanUsername.length < 3 || cleanUsername.length > 20) {
    return {
      valid: false,
      cleanUsername,
      reason: 'Username must be between 3 and 20 characters long.',
    };
  }
  if (!/^[a-zA-Z0-9_-]{3,20}$/.test(cleanUsername)) {
    return {
      valid: false,
      cleanUsername,
      reason: 'Username may only contain letters, numbers, underscores (_), and hyphens (-).',
    };
  }
  return {
    valid: true,
    cleanUsername,
    reason: 'Valid format.',
  };
}

export async function checkUsernameAvailability(
  rawUsername: string,
  excludeUid?: string
): Promise<{
  available: boolean;
  valid: boolean;
  cleanUsername: string;
  reason: string;
}> {
  const fmt = validateUsernameFormat(rawUsername);
  if (!fmt.valid) {
    return {
      available: false,
      valid: false,
      cleanUsername: fmt.cleanUsername,
      reason: fmt.reason,
    };
  }

  const allUsers = await db.select().from(users);
  const lowerTarget = fmt.cleanUsername.toLowerCase();
  const conflict = allUsers.find(
    (u) =>
      u.usernameSetupCompleted &&
      u.username.trim().length > 0 &&
      u.username.trim().toLowerCase() === lowerTarget &&
      u.uid !== excludeUid
  );

  if (conflict) {
    return {
      available: false,
      valid: true,
      cleanUsername: fmt.cleanUsername,
      reason: `Username "${fmt.cleanUsername}" is already taken by another player. Please choose a different username.`,
    };
  }

  return {
    available: true,
    valid: true,
    cleanUsername: fmt.cleanUsername,
    reason: `Username "${fmt.cleanUsername}" is available!`,
  };
}

async function cascadeUsernameChangeAcrossPlatform(uid: string, newUsername: string) {
  // Update game records
  await db
    .update(gameRecords)
    .set({ username: newUsername })
    .where(eq(gameRecords.userUid, uid));

  // Update active searching matchmaking queue entries
  await db
    .update(matchmakingQueue)
    .set({ requesterUsername: newUsername, updatedAt: new Date() })
    .where(eq(matchmakingQueue.requesterUid, uid));

  await db
    .update(matchmakingQueue)
    .set({ partnerUsername: newUsername, updatedAt: new Date() })
    .where(eq(matchmakingQueue.partnerUid, uid));

  // Update pending invitations
  await db
    .update(gameInvitations)
    .set({ senderUsername: newUsername, updatedAt: new Date() })
    .where(eq(gameInvitations.senderUid, uid));

  await db
    .update(gameInvitations)
    .set({ targetUsername: newUsername, updatedAt: new Date() })
    .where(eq(gameInvitations.targetUid, uid));
}

export async function completeInitialUsernameSetup(uid: string, desiredUsername: string) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Account not found.');
    }
    const user = userRows[0];
    if (user.usernameSetupCompleted && user.username && user.username.trim().length >= 3) {
      throw new Error(
        'Initial username setup has already been completed. Changing your username now requires an Official Rename Card (10,000 Coins).'
      );
    }

    const check = await checkUsernameAvailability(desiredUsername, uid);
    if (!check.valid || !check.available) {
      throw new Error(check.reason);
    }

    const updated = await db
      .update(users)
      .set({
        username: check.cleanUsername,
        usernameSetupCompleted: true,
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

    await cascadeUsernameChangeAcrossPlatform(uid, check.cleanUsername);

    return sanitizeUserRow(updated[0]);
  } catch (error) {
    console.error('Database completeInitialUsernameSetup failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to set initial username.';
    throw new Error(msg, { cause: error });
  }
}

export async function redeemRenameCardForUsername(uid: string, desiredUsername: string) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Account not found.');
    }
    const user = userRows[0];
    if ((user.renameCards || 0) < 1) {
      throw new Error(
        `You need 1 Official Rename Card to change your username. Purchase a Rename Card in the Rewards Shop for ${RENAME_CARD_COST_COINS.toLocaleString()} Coins.`
      );
    }

    if (user.username.trim().toLowerCase() === desiredUsername.trim().toLowerCase()) {
      throw new Error('New username must be different from your current username.');
    }

    const check = await checkUsernameAvailability(desiredUsername, uid);
    if (!check.valid || !check.available) {
      throw new Error(check.reason);
    }

    const nextRenameCards = Math.max(0, (user.renameCards || 0) - 1);
    const updated = await db
      .update(users)
      .set({
        username: check.cleanUsername,
        renameCards: nextRenameCards,
        usernameSetupCompleted: true,
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

    await cascadeUsernameChangeAcrossPlatform(uid, check.cleanUsername);

    return sanitizeUserRow(updated[0]);
  } catch (error) {
    console.error('Database useRenameCardForUsername failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to change username.';
    throw new Error(msg, { cause: error });
  }
}

export async function purchaseRewardShopItem(uid: string, itemId: string) {
  try {
    const skinCatalogMatch = ARCADE_SKINS.find((s) => s.id === itemId);
    if (
      skinCatalogMatch &&
      (!skinCatalogMatch.directPurchaseAllowed ||
        !isDirectCoinPurchaseAllowed(skinCatalogMatch.rarity) ||
        skinCatalogMatch.costCoins <= 0)
    ) {
      throw new Error(
        `"${skinCatalogMatch.name}" (${skinCatalogMatch.rarity}) is a Chest-Exclusive cosmetic and cannot be purchased directly with coins.`
      );
    }

    const shopItem = REWARD_SHOP_ITEMS.find((item) => item.id === itemId);
    if (!shopItem) {
      throw new Error('Reward item not found in the official shop catalog.');
    }

    if (
      shopItem.rarity &&
      (!isDirectCoinPurchaseAllowed(shopItem.rarity) || shopItem.costCoins <= 0)
    ) {
      throw new Error(
        `"${shopItem.name}" (${shopItem.rarity}) is exclusively obtained from Chests and cannot be purchased with coins.`
      );
    }

    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }
    const user = userRows[0];

    const unlockedList: string[] = (() => {
      try {
        return JSON.parse(user.unlockedItems || '[]');
      } catch {
        return [];
      }
    })();

    if (!shopItem.consumable && unlockedList.includes(shopItem.id)) {
      throw new Error(`You already own ${shopItem.name}.`);
    }

    if (user.coins < shopItem.costCoins) {
      throw new Error(
        `Insufficient coins! You need ${shopItem.costCoins.toLocaleString()} Coins (current balance: ${user.coins.toLocaleString()} Coins). Play 2v2 Couple Matches to earn coins.`
      );
    }

    const { nextCoins } = clampCoinsToCapacity(user.coins, -shopItem.costCoins);
    const nextRenameCards =
      shopItem.id === 'rename-card' ? (user.renameCards || 0) + 1 : user.renameCards || 0;
    const nextUnlocked = shopItem.consumable
      ? unlockedList
      : Array.from(new Set([...unlockedList, shopItem.id]));
    const nextEquippedSkin =
      shopItem.category === 'skin' ? shopItem.id : user.equippedSkin || 'skin-classic-notebook';

    const updated = await db
      .update(users)
      .set({
        coins: nextCoins,
        renameCards: nextRenameCards,
        unlockedItems: JSON.stringify(nextUnlocked),
        equippedSkin: nextEquippedSkin,
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

    const coupleCtx = await getCoupleContextForUser(uid);

    if (shopItem.costCoins > 0) {
      await db.insert(coinTransactions).values({
        userUid: uid,
        coupleId: coupleCtx.activeCouple?.id || 0,
        amount: -shopItem.costCoins,
        balanceAfter: nextCoins,
        txType: shopItem.id === 'rename-card' ? 'rename_card_purchase' : 'shop_purchase',
        referenceId: `shop-${shopItem.id}-${Date.now()}`,
        description: `Purchased ${shopItem.name}`,
      });
    }

    await db.insert(itemTransactions).values({
      userUid: uid,
      txType: 'direct_coin_purchase',
      itemCategory: shopItem.category,
      itemId: shopItem.id,
      itemName: shopItem.name,
      rarity: shopItem.rarity || 'Common',
      quantityDelta: 1,
      coinsDelta: -shopItem.costCoins,
      wasDuplicate: false,
      description: `Purchased ${shopItem.name} for ${shopItem.costCoins.toLocaleString()} Coins`,
    });

    return sanitizeUserRow(updated[0]);
  } catch (error) {
    console.error('Database purchaseRewardShopItem failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to purchase item.';
    throw new Error(msg, { cause: error });
  }
}

export async function equipOrUnequipSkin(
  uid: string,
  skinId: string,
  applyToCouple?: boolean
) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }
    const user = userRows[0];

    const targetSkinId = (skinId || '').trim() || 'skin-classic-notebook';
    const skinDef = ARCADE_SKINS.find(
      (s) => s.id === targetSkinId || s.previewCode === targetSkinId
    );
    if (!skinDef) {
      throw new Error('Selected skin does not exist in the arcade catalog.');
    }

    const unlockedList: string[] = (() => {
      try {
        return JSON.parse(user.unlockedItems || '[]');
      } catch {
        return [];
      }
    })();

    const isStarter =
      skinDef.acquisitionSource === 'starter' ||
      skinDef.id === 'skin-classic-notebook';
    if (!isStarter && !unlockedList.includes(skinDef.id)) {
      throw new Error(
        `You cannot equip "${skinDef.name}" (${skinDef.rarity}) because you have not bought or obtained it from a chest yet.`
      );
    }

    const nextUnlocked = isStarter
      ? Array.from(new Set([...unlockedList, skinDef.id]))
      : unlockedList;

    const updated = await db
      .update(users)
      .set({
        equippedSkin: skinDef.id,
        unlockedItems: JSON.stringify(nextUnlocked),
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

      if (applyToCouple) {
      const coupleCtx = await getCoupleContextForUser(uid);
      if (coupleCtx.activeCouple) {
        await db
          .update(couplePairings)
          .set({
            equippedCoupleSkin: skinDef.id,
            updatedAt: new Date(),
          })
          .where(eq(couplePairings.id, coupleCtx.activeCouple.id));
      }
    }

    return sanitizeUserRow(updated[0]);
  } catch (error) {
    console.error('Database equipOrUnequipSkin failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to equip skin.';
    throw new Error(msg, { cause: error });
  }
}

/* ============================================================================
   UPLOADED PROFILE PICTURE, COSMETIC BANNERS, 5-TIER CHESTS & CUSTOM KEYS
   ============================================================================ */

export async function updateUserProfilePhoto(uid: string, customPhotoUrl: string) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }

    const cleanUrl = (customPhotoUrl || '').trim();
    let mimeType = 'image/webp';
    let byteLength = 0;

    if (cleanUrl.length > 0) {
      const mimeMatch = cleanUrl.match(
        /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/i
      );
      if (!mimeMatch) {
        throw new Error(
          'Unsupported image format. Please upload a PNG, JPG, JPEG, or WebP image.'
        );
      }
      mimeType = mimeMatch[1].toLowerCase();
      const base64Body = mimeMatch[2];
      byteLength = Math.floor((base64Body.length * 3) / 4);

      if (byteLength > 5 * 1024 * 1024) {
        throw new Error(
          'Profile picture exceeds the 5 MB maximum size limit. Please choose an image under 5 MB.'
        );
      }
    }

    const now = new Date();

    // 1. Save or remove in persistent profile_pictures table associated with unique user_uid
    const existingPic = await db
      .select()
      .from(profilePictures)
      .where(eq(profilePictures.userUid, uid));

    if (cleanUrl.length > 0) {
      if (existingPic.length > 0) {
        await db
          .update(profilePictures)
          .set({
            mimeType,
            byteLength,
            imageDataUrl: cleanUrl,
            updatedAt: now,
          })
          .where(eq(profilePictures.userUid, uid));
      } else {
        await db.insert(profilePictures).values({
          userUid: uid,
          mimeType,
          byteLength,
          imageDataUrl: cleanUrl,
          updatedAt: now,
          createdAt: now,
        });
      }
    } else if (existingPic.length > 0) {
      await db
        .update(profilePictures)
        .set({
          byteLength: 0,
          imageDataUrl: '',
          updatedAt: now,
        })
        .where(eq(profilePictures.userUid, uid));
    }

    // 2. Save in users profile record (both customPhotoUrl and customAvatarUrl for full compatibility)
    const updated = await db
      .update(users)
      .set({
        customPhotoUrl: cleanUrl,
        customAvatarUrl: cleanUrl,
        lastSeenAt: now,
      })
      .where(eq(users.uid, uid))
      .returning();

    // 3. Cascade updated photo to pending invitations sent by this user
    await db
      .update(gameInvitations)
      .set({
        senderCustomPhotoUrl: cleanUrl,
        updatedAt: now,
      })
      .where(eq(gameInvitations.senderUid, uid));

    return sanitizeUserRow(updated[0], { isOwner: true });
  } catch (error) {
    console.error('Database updateUserProfilePhoto failed:', error);
    const msg =
      error instanceof Error ? error.message : 'Failed to update profile picture.';
    throw new Error(msg, { cause: error });
  }
}

export async function purchaseArcadeBanner(uid: string, bannerId: string) {
  try {
    const bannerDef = ARCADE_BANNERS.find((b) => b.id === bannerId);
    if (!bannerDef) {
      throw new Error('Selected banner does not exist in the arcade catalog.');
    }
    if (
      !bannerDef.directPurchaseAllowed ||
      !isDirectCoinPurchaseAllowed(bannerDef.rarity) ||
      bannerDef.costCoins <= 0
    ) {
      throw new Error(
        `"${bannerDef.name}" (${bannerDef.rarity}) is a Chest-Exclusive banner and cannot be purchased directly with coins.`
      );
    }

    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }
    const user = userRows[0];

    const unlockedBanners: string[] = (() => {
      try {
        return JSON.parse(user.unlockedBannersJson || '["banner-sketchbook-grid"]');
      } catch {
        return ['banner-sketchbook-grid'];
      }
    })();

    if (unlockedBanners.includes(bannerDef.id)) {
      throw new Error(`You already own the "${bannerDef.name}" banner.`);
    }

    if (user.coins < bannerDef.costCoins) {
      throw new Error(
        `Insufficient coins! You need ${bannerDef.costCoins.toLocaleString()} Coins (current balance: ${user.coins.toLocaleString()} Coins).`
      );
    }

    const { nextCoins } = clampCoinsToCapacity(user.coins, -bannerDef.costCoins);
    const nextUnlockedBanners = Array.from(
      new Set([...unlockedBanners, 'banner-sketchbook-grid', bannerDef.id])
    );

    const updated = await db
      .update(users)
      .set({
        coins: nextCoins,
        unlockedBannersJson: JSON.stringify(nextUnlockedBanners),
        equippedBanner: bannerDef.id,
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

    const coupleCtx = await getCoupleContextForUser(uid);
    if (bannerDef.costCoins > 0) {
      await db.insert(coinTransactions).values({
        userUid: uid,
        coupleId: coupleCtx.activeCouple?.id || 0,
        amount: -bannerDef.costCoins,
        balanceAfter: nextCoins,
        txType: 'banner_purchase',
        referenceId: `banner-${bannerDef.id}-${Date.now()}`,
        description: `Purchased Banner: ${bannerDef.name} (${bannerDef.rarity})`,
      });
    }

    await db.insert(itemTransactions).values({
      userUid: uid,
      txType: 'direct_coin_purchase',
      itemCategory: 'banner',
      itemId: bannerDef.id,
      itemName: bannerDef.name,
      rarity: bannerDef.rarity,
      quantityDelta: 1,
      coinsDelta: -bannerDef.costCoins,
      wasDuplicate: false,
      description: `Purchased Banner: ${bannerDef.name} (${bannerDef.rarity}) for ${bannerDef.costCoins.toLocaleString()} Coins`,
    });

    return sanitizeUserRow(updated[0]);
  } catch (error) {
    console.error('Database purchaseArcadeBanner failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to purchase banner.';
    throw new Error(msg, { cause: error });
  }
}

export async function equipOrUnequipBanner(
  uid: string,
  bannerId: string,
  applyToCouple?: boolean
) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }
    const user = userRows[0];

    const targetBannerId = (bannerId || '').trim() || 'banner-warm-sketchbook';
    const bannerDef = getBannerById(targetBannerId);
    if (!bannerDef) {
      throw new Error('Selected banner does not exist in the arcade catalog.');
    }

    const unlockedBanners: string[] = (() => {
      try {
        return JSON.parse(user.unlockedBannersJson || '["banner-warm-sketchbook"]');
      } catch {
        return ['banner-warm-sketchbook'];
      }
    })();

    const isStarter =
      bannerDef.acquisitionSource === 'starter' ||
      bannerDef.id === 'banner-warm-sketchbook' ||
      bannerDef.id === 'banner-sketchbook-grid';

    if (!isStarter && !unlockedBanners.includes(bannerDef.id)) {
      throw new Error(
        `You cannot equip "${bannerDef.name}" (${bannerDef.rarity}) because you have not bought or obtained it from a chest yet.`
      );
    }

    const nextUnlockedBanners = isStarter
      ? Array.from(new Set([...unlockedBanners, bannerDef.id]))
      : unlockedBanners;

    const updated = await db
      .update(users)
      .set({
        equippedBanner: bannerDef.id,
        unlockedBannersJson: JSON.stringify(nextUnlockedBanners),
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

    if (applyToCouple) {
      const coupleCtx = await getCoupleContextForUser(uid);
      if (coupleCtx.activeCouple) {
        await db
          .update(couplePairings)
          .set({
            coupleBanner: bannerDef.id,
            updatedAt: new Date(),
          })
          .where(eq(couplePairings.id, coupleCtx.activeCouple.id));
      }
    }

    return sanitizeUserRow(updated[0]);
  } catch (error) {
    console.error('Database equipOrUnequipBanner failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to equip banner.';
    throw new Error(msg, { cause: error });
  }
}

export async function purchaseChestToInventory(
  uid: string,
  chestTier: SkinRarity,
  quantity = 1
) {
  try {
    const safeQty = Math.max(1, Math.min(10, Math.floor(quantity || 1)));
    const chestDef = ARCADE_CHESTS.find((c) => c.tier === chestTier);
    if (!chestDef) {
      throw new Error('Invalid chest tier selected.');
    }

    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }
    const user = userRows[0];

    const totalCost = chestDef.costCoins * safeQty;
    if (user.coins < totalCost) {
      throw new Error(
        `Insufficient coins! You need ${totalCost.toLocaleString()} Coins to buy ${safeQty}x ${chestDef.name} (current balance: ${user.coins.toLocaleString()} Coins).`
      );
    }

    const nextCoins = user.coins - totalCost;
    const chestInv = parseTierCountMap(user.chestInventoryJson);
    chestInv[chestDef.tier] = (chestInv[chestDef.tier] || 0) + safeQty;

    const updated = await db
      .update(users)
      .set({
        coins: nextCoins,
        chestInventoryJson: JSON.stringify(chestInv),
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

    const coupleCtx = await getCoupleContextForUser(uid);
    await db.insert(coinTransactions).values({
      userUid: uid,
      coupleId: coupleCtx.activeCouple?.id || 0,
      amount: -totalCost,
      balanceAfter: nextCoins,
      txType: 'chest_purchase',
      referenceId: `chest-buy-${chestDef.id}-${Date.now()}`,
      description: `Purchased ${safeQty}x ${chestDef.name}`,
    });

    return sanitizeUserRow(updated[0]);
  } catch (error) {
    console.error('Database purchaseChestToInventory failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to purchase chest.';
    throw new Error(msg, { cause: error });
  }
}

function rollChestRarityServerSide(probabilities: Record<SkinRarity, number>): SkinRarity {
  const rarities: SkinRarity[] = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary'];
  // Roll 0..9999 for 0.01% precision
  const roll = crypto.randomInt(0, 10000);
  let cumulative = 0;
  for (const r of rarities) {
    const pct = probabilities[r] || 0;
    if (pct <= 0) continue;
    cumulative += Math.round(pct * 100);
    if (roll < cumulative) {
      return r;
    }
  }
  // Fallback to highest non-zero rarity
  for (let i = rarities.length - 1; i >= 0; i--) {
    if ((probabilities[rarities[i]] || 0) > 0) {
      return rarities[i];
    }
  }
  return 'Common';
}

export async function toggleRankedShieldCardArmed(uid: string, armed: boolean) {
  try {
    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }
    const user = userRows[0];
    const ownedShields = Math.max(0, Number(user.shieldCards) || 0);

    if (armed && ownedShields < 1) {
      throw new Error(
        'You do not have a Ranked Shield Card in your inventory. Obtain Ranked Shield Cards from Rare, Epic, or Legendary Chests!'
      );
    }

    const nextArmed = Boolean(armed && ownedShields > 0);
    const updated = await db
      .update(users)
      .set({
        shieldCardArmed: nextArmed,
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

    await db.insert(itemTransactions).values({
      userUid: uid,
      txType: 'shield_card_armed',
      itemCategory: 'consumable',
      itemId: 'ranked-shield-card',
      itemName: 'Ranked Shield Card',
      rarity: 'Rare',
      quantityDelta: 0,
      coinsDelta: 0,
      wasDuplicate: false,
      description: nextArmed
        ? 'Pre-equipped Ranked Shield Card for next 2v2 Couple Mode match'
        : 'Unequipped Ranked Shield Card from 2v2 standby',
    });

    return sanitizeUserRow(updated[0]);
  } catch (error) {
    console.error('Database toggleRankedShieldCardArmed failed:', error);
    const msg =
      error instanceof Error ? error.message : 'Failed to update Ranked Shield Card status.';
    throw new Error(msg, { cause: error });
  }
}

export async function openArcadeChest(input: {
  uid: string;
  chestTier: SkinRarity;
  openMethod: 'coins' | 'key' | 'inventory';
}) {
  try {
    const chestDef = ARCADE_CHESTS.find((c) => c.tier === input.chestTier);
    if (!chestDef) {
      throw new Error('Selected chest tier does not exist.');
    }

    const userRows = await db.select().from(users).where(eq(users.uid, input.uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }
    const user = userRows[0];

    const chestInv = parseTierCountMap(user.chestInventoryJson);
    const keyInv = parseTierCountMap(user.keyInventoryJson);
    let nextCoins = Math.max(0, Math.min(MAX_COIN_CAPACITY, Number(user.coins) || 0));

    // 1. Validate and deduct payment / key / stored chest
    if (input.openMethod === 'key') {
      const ownedKeys = keyInv[chestDef.tier] || 0;
      if (ownedKeys < 1) {
        const keyDef = ARCADE_KEYS.find((k) => k.tier === chestDef.tier);
        throw new Error(
          `You need 1 ${keyDef?.name || `${chestDef.tier} Key`} to unlock a ${chestDef.name}. Complete Daily, Weekly, or Monthly Challenges to earn keys!`
        );
      }
      keyInv[chestDef.tier] = Math.max(0, ownedKeys - 1);
    } else if (input.openMethod === 'inventory') {
      const ownedChests = chestInv[chestDef.tier] || 0;
      if (ownedChests < 1) {
        throw new Error(
          `You do not have a stored ${chestDef.name} in your inventory.`
        );
      }
      chestInv[chestDef.tier] = Math.max(0, ownedChests - 1);
    } else if (input.openMethod === 'coins') {
      if (nextCoins < chestDef.costCoins) {
        throw new Error(
          `Insufficient coins! Opening a ${chestDef.name} costs ${chestDef.costCoins.toLocaleString()} Coins (current balance: ${nextCoins.toLocaleString()} Coins).`
        );
      }
      nextCoins = clampCoinsToCapacity(nextCoins, -chestDef.costCoins).nextCoins;
    } else {
      throw new Error('Invalid chest opening method.');
    }

    const coinsAfterOpenCost = nextCoins;
    const unlockedSkins: string[] = (() => {
      try {
        return JSON.parse(user.unlockedItems || '[]');
      } catch {
        return [];
      }
    })();

    const unlockedBanners: string[] = (() => {
      try {
        return JSON.parse(user.unlockedBannersJson || '["banner-sketchbook-grid"]');
      } catch {
        return ['banner-sketchbook-grid'];
      }
    })();

    let nextUnlockedSkins = [...unlockedSkins];
    let nextUnlockedBanners = [...unlockedBanners];
    let nextShieldCards = Math.max(0, Number(user.shieldCards) || 0);
    let duplicateCoinsAwarded = 0;
    let rawDuplicateCompensation = 0;
    let coinsOverflowClipped = 0;
    let alreadyOwned = false;

    // 2. Check if Rare (2%), Epic (5%), or Legendary (10%) Chest rolls a Ranked Shield Card consumable
    const shieldDropPct =
      chestDef.rankedShieldDropPercent ?? RANKED_SHIELD_DROP_RATES[chestDef.tier] ?? 0;
    const shieldRoll = crypto.randomInt(0, 10000);
    const rolledShieldCard =
      shieldDropPct > 0 && shieldRoll < Math.round(shieldDropPct * 100);

    type ChosenDrop = {
      category: 'skin' | 'banner' | 'consumable';
      id: string;
      name: string;
      rarity: SkinRarity;
      description: string;
    };

    let chosen: ChosenDrop;

    if (rolledShieldCard) {
      nextShieldCards += 1;
      chosen = {
        category: 'consumable',
        id: 'ranked-shield-card',
        name: 'Ranked Shield Card',
        rarity: chestDef.tier,
        description:
          'Single-use 2v2 Couple Mode protection card. Pre-equip in the 2v2 lobby to prevent XP loss on your next 2v2 loss.',
      };
    } else {
      // 3. Roll cosmetic rarity server-side
      const rolledRarity = rollChestRarityServerSide(chestDef.rarityProbabilities);

      const eligibleSkins = ARCADE_SKINS.filter(
        (s) => s.acquisitionSource !== 'starter' && s.rarity === rolledRarity
      );
      const eligibleBanners = ARCADE_BANNERS.filter(
        (b) => b.acquisitionSource !== 'starter' && b.rarity === rolledRarity
      );

      let candidates: ChosenDrop[] = [
        ...eligibleSkins.map((s) => ({
          category: 'skin' as const,
          id: s.id,
          name: s.name,
          rarity: s.rarity,
          description: s.description,
        })),
        ...eligibleBanners.map((b) => ({
          category: 'banner' as const,
          id: b.id,
          name: b.name,
          rarity: b.rarity,
          description: b.description,
        })),
      ];

      if (candidates.length === 0) {
        const fallbackPool = getRewardPoolForChest(chestDef.tier).filter(
          (item) => item.category !== 'consumable'
        );
        candidates = fallbackPool.map((item) => ({
          category: item.category,
          id: item.id,
          name: item.name,
          rarity: item.rarity,
          description: item.description,
        }));
      }

      const chosenIndex = crypto.randomInt(0, candidates.length);
      chosen = candidates[chosenIndex];

      alreadyOwned =
        chosen.category === 'skin'
          ? unlockedSkins.includes(chosen.id)
          : unlockedBanners.includes(chosen.id);

      if (alreadyOwned) {
        rawDuplicateCompensation = DUPLICATE_COSMETIC_COIN_PAYOUT[chosen.rarity] || 100;
        const clamped = clampCoinsToCapacity(nextCoins, rawDuplicateCompensation);
        nextCoins = clamped.nextCoins;
        duplicateCoinsAwarded = clamped.actualDelta;
        coinsOverflowClipped = clamped.overflowClipped;
      } else if (chosen.category === 'skin') {
        nextUnlockedSkins = Array.from(new Set([...unlockedSkins, chosen.id]));
      } else if (chosen.category === 'banner') {
        nextUnlockedBanners = Array.from(
          new Set([...unlockedBanners, 'banner-sketchbook-grid', chosen.id])
        );
      }
    }

    const updatedUserRows = await db
      .update(users)
      .set({
        coins: nextCoins,
        shieldCards: nextShieldCards,
        unlockedItems: JSON.stringify(nextUnlockedSkins),
        unlockedBannersJson: JSON.stringify(nextUnlockedBanners),
        chestInventoryJson: JSON.stringify(chestInv),
        keyInventoryJson: JSON.stringify(keyInv),
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, input.uid))
      .returning();

    const coupleCtx = await getCoupleContextForUser(input.uid);

    if (input.openMethod === 'coins') {
      await db.insert(coinTransactions).values({
        userUid: input.uid,
        coupleId: coupleCtx.activeCouple?.id || 0,
        amount: -chestDef.costCoins,
        balanceAfter: coinsAfterOpenCost,
        txType: 'chest_open_coins',
        referenceId: `chest-open-${chestDef.id}-${Date.now()}`,
        description: `Opened ${chestDef.name} with Coins`,
      });
    }

    if (alreadyOwned && rawDuplicateCompensation > 0) {
      await db.insert(coinTransactions).values({
        userUid: input.uid,
        coupleId: coupleCtx.activeCouple?.id || 0,
        amount: duplicateCoinsAwarded,
        balanceAfter: nextCoins,
        txType: 'chest_duplicate_conversion',
        referenceId: `dup-${chosen.id}-${Date.now()}`,
        description: `Duplicate ${chosen.rarity} ${
          chosen.category === 'skin' ? 'Skin' : 'Banner'
        } (${chosen.name}) converted to +${duplicateCoinsAwarded.toLocaleString()} Coins`,
      });
    }

    await db.insert(itemTransactions).values({
      userUid: input.uid,
      txType: rolledShieldCard
        ? 'shield_card_drop'
        : alreadyOwned
        ? 'duplicate_conversion'
        : 'chest_reward',
      itemCategory: chosen.category,
      itemId: chosen.id,
      itemName: chosen.name,
      rarity: chosen.rarity,
      quantityDelta: alreadyOwned ? 0 : 1,
      coinsDelta:
        (input.openMethod === 'coins' ? -chestDef.costCoins : 0) + duplicateCoinsAwarded,
      wasDuplicate: alreadyOwned,
      description: rolledShieldCard
        ? `Obtained Ranked Shield Card from ${chestDef.name}`
        : alreadyOwned
        ? `Duplicate ${chosen.name} (${chosen.rarity}) converted into +${duplicateCoinsAwarded.toLocaleString()} Coins`
        : `Unlocked ${chosen.name} (${chosen.rarity}) from ${chestDef.name}`,
    });

    const insertedOpening = await db
      .insert(chestOpenings)
      .values({
        userUid: input.uid,
        chestTier: chestDef.tier,
        openMethod: input.openMethod,
        rewardCategory: chosen.category,
        rewardId: chosen.id,
        rewardName: chosen.name,
        rewardRarity: chosen.rarity,
        wasDuplicate: alreadyOwned,
        duplicateCoinsAwarded: rawDuplicateCompensation || duplicateCoinsAwarded,
      })
      .returning();

    const recentOpenings = await db
      .select()
      .from(chestOpenings)
      .where(eq(chestOpenings.userUid, input.uid))
      .orderBy(desc(chestOpenings.createdAt))
      .limit(25);

    return {
      profile: sanitizeUserRow(updatedUserRows[0]),
      openingResult: {
        ...insertedOpening[0],
        rewardDescription: chosen.description,
        chestName: chestDef.name,
        coinsOverflowClipped,
      },
      chestOpenings: recentOpenings,
    };
  } catch (error) {
    console.error('Database openArcadeChest failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to open chest.';
    throw new Error(msg, { cause: error });
  }
}

export async function registerUserWithEmail(input: {
  email: string;
  password: string;
  username?: string;
  firebaseUid?: string;
  keepSignedIn?: boolean;
}) {
  try {
    const keepSignedIn = input.keepSignedIn !== false;
    const cleanEmail = input.email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new Error('Please provide a valid email address.');
    }
    if (!input.password || input.password.length < 6) {
      throw new Error('Password must be at least 6 characters.');
    }

    const existing = await db
      .select()
      .from(users)
      .where(eq(users.email, cleanEmail));

    if (existing.length > 0 && existing[0].passwordHash) {
      throw new Error('An account with this email already exists. Please sign in instead.');
    }

    const passwordHash = hashPassword(input.password);
    const verificationCode = generateRandomCode(6);
    const uid =
      existing[0]?.uid ||
      input.firebaseUid ||
      `usr_${crypto.randomBytes(8).toString('hex')}`;

    if (existing.length > 0) {
      const hasCompletedUsername = Boolean(
        existing[0].usernameSetupCompleted &&
          existing[0].username &&
          existing[0].username.trim().length >= 3
      );
      const updated = await db
        .update(users)
        .set({
          username: hasCompletedUsername ? existing[0].username.trim() : '',
          usernameSetupCompleted: hasCompletedUsername,
          passwordHash,
          verificationCode,
          presenceStatus: 'online',
          lastSeenAt: new Date(),
        })
        .where(eq(users.uid, existing[0].uid))
        .returning();

      return {
        profile: sanitizeUserRow(updated[0], { isOwner: true }),
        verificationCode,
        sessionToken: createSignedSessionToken(updated[0].uid, cleanEmail, keepSignedIn),
        keepSignedIn,
      };
    }

    // Every newly registered user starts with 0 coins and usernameSetupCompleted: false
    // so they are always redirected to the dedicated Choose Your Username screen before entering the arcade.
    const inserted = await db
      .insert(users)
      .values({
        uid,
        email: cleanEmail,
        username: '',
        usernameSetupCompleted: false,
        renameCards: 0,
        passwordHash,
        emailVerified: false,
        verificationCode,
        avatar: 'kitsune',
        xp: 0,
        level: 1,
        coins: 0,
        streak: 1,
        wins: 0,
        losses: 0,
        draws: 0,
        presenceStatus: 'online',
      })
      .returning();

    return {
      profile: sanitizeUserRow(inserted[0], { isOwner: true }),
      verificationCode,
      sessionToken: createSignedSessionToken(inserted[0].uid, cleanEmail, keepSignedIn),
      keepSignedIn,
    };
  } catch (error) {
    console.error('Database registerUserWithEmail failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to register account.';
    throw new Error(msg, { cause: error });
  }
}

export async function signInUserWithEmail(input: {
  email: string;
  password: string;
  keepSignedIn?: boolean;
}) {
  try {
    const keepSignedIn = input.keepSignedIn !== false;
    const cleanEmail = input.email.trim().toLowerCase();
    const existing = await db
      .select()
      .from(users)
      .where(eq(users.email, cleanEmail));

    if (existing.length === 0) {
      throw new Error('No account found with this email address. Please sign up first.');
    }

    const user = existing[0];
    const computedHash = hashPassword(input.password);
    if (!user.passwordHash || user.passwordHash !== computedHash) {
      throw new Error('Invalid email or password. Please check your credentials.');
    }

    let resolvedPhoto = (user.customPhotoUrl || user.customAvatarUrl || '').trim();
    if (!resolvedPhoto) {
      const picRows = await db
        .select()
        .from(profilePictures)
        .where(eq(profilePictures.userUid, user.uid));
      if (picRows[0]?.imageDataUrl) {
        resolvedPhoto = picRows[0].imageDataUrl;
      }
    }

    const updated = await db
      .update(users)
      .set({
        presenceStatus: 'online',
        lastSeenAt: new Date(),
        ...(resolvedPhoto && !user.customPhotoUrl
          ? { customPhotoUrl: resolvedPhoto, customAvatarUrl: resolvedPhoto }
          : {}),
      })
      .where(eq(users.uid, user.uid))
      .returning();

    return {
      profile: sanitizeUserRow(updated[0], { isOwner: true }),
      sessionToken: createSignedSessionToken(updated[0].uid, updated[0].email, keepSignedIn),
      keepSignedIn,
    };
  } catch (error) {
    console.error('Database signInUserWithEmail failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to sign in.';
    throw new Error(msg, { cause: error });
  }
}

export async function verifyUserEmailCode(uid: string, code: string) {
  try {
    const rows = await db.select().from(users).where(eq(users.uid, uid));
    if (!rows.length) {
      throw new Error('Account not found.');
    }
    const user = rows[0];
    if (user.emailVerified) {
      return sanitizeUserRow(user, { isOwner: true });
    }
    const cleanCode = code.trim().toUpperCase();
    if (user.verificationCode && cleanCode !== user.verificationCode.toUpperCase()) {
      throw new Error('Invalid verification code. Please check the 6-character code.');
    }

    const nextXp = user.xp + 15;
    const { level } = calculateLevelFromXp(nextXp);
    const updated = await db
      .update(users)
      .set({
        emailVerified: true,
        verificationCode: '',
        xp: nextXp,
        level,
      })
      .where(eq(users.uid, uid))
      .returning();

    return sanitizeUserRow(updated[0], { isOwner: true });
  } catch (error) {
    console.error('Database verifyUserEmailCode failed:', error);
    const msg = error instanceof Error ? error.message : 'Email verification failed.';
    throw new Error(msg, { cause: error });
  }
}

export async function createPasswordResetRequest(email: string) {
  try {
    const cleanEmail = email.trim().toLowerCase();
    const rows = await db.select().from(users).where(eq(users.email, cleanEmail));
    if (!rows.length) {
      throw new Error('No registered account found for that email address.');
    }
    const resetToken = generateRandomCode(6);
    await db
      .update(users)
      .set({ resetToken })
      .where(eq(users.uid, rows[0].uid));
    return { email: cleanEmail, resetToken };
  } catch (error) {
    console.error('Database createPasswordResetRequest failed:', error);
    const msg = error instanceof Error ? error.message : 'Could not initiate password reset.';
    throw new Error(msg, { cause: error });
  }
}

export async function completePasswordResetWithToken(input: {
  email: string;
  resetToken: string;
  newPassword: string;
}) {
  try {
    const cleanEmail = input.email.trim().toLowerCase();
    const cleanToken = input.resetToken.trim().toUpperCase();
    if (!input.newPassword || input.newPassword.length < 6) {
      throw new Error('New password must be at least 6 characters.');
    }
    const rows = await db.select().from(users).where(eq(users.email, cleanEmail));
    if (!rows.length) {
      throw new Error('Account not found.');
    }
    const user = rows[0];
    if (!user.resetToken || user.resetToken.toUpperCase() !== cleanToken) {
      throw new Error('Invalid or expired password reset code.');
    }
    const passwordHash = hashPassword(input.newPassword);
    const updated = await db
      .update(users)
      .set({
        passwordHash,
        resetToken: '',
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, user.uid))
      .returning();

    return {
      profile: sanitizeUserRow(updated[0], { isOwner: true }),
      sessionToken: createSignedSessionToken(updated[0].uid, updated[0].email, true),
    };
  } catch (error) {
    console.error('Database completePasswordResetWithToken failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to reset password.';
    throw new Error(msg, { cause: error });
  }
}

export async function getOrCreateOAuthPlayerProfile(
  uid: string,
  email: string,
  googleDisplayName?: string,
  keepSignedIn = true
) {
  try {
    const cleanEmail = email.trim().toLowerCase();
    const existingByEmail = await db
      .select()
      .from(users)
      .where(eq(users.email, cleanEmail));

    if (existingByEmail.length > 0) {
      let nextPetState = existingByEmail[0].petState;
      if (googleDisplayName && googleDisplayName.trim()) {
        try {
          const parsed = JSON.parse(existingByEmail[0].petState || '{}');
          nextPetState = JSON.stringify({
            ...parsed,
            googleDisplayName: googleDisplayName.trim(),
          });
        } catch {
          // keep existing petState
        }
      }

      let resolvedPhoto = (
        existingByEmail[0].customPhotoUrl ||
        existingByEmail[0].customAvatarUrl ||
        ''
      ).trim();
      if (!resolvedPhoto) {
        const picRows = await db
          .select()
          .from(profilePictures)
          .where(eq(profilePictures.userUid, existingByEmail[0].uid));
        if (picRows[0]?.imageDataUrl) {
          resolvedPhoto = picRows[0].imageDataUrl;
        }
      }

      const updated = await db
        .update(users)
        .set({
          emailVerified: true,
          petState: nextPetState,
          presenceStatus: 'online',
          lastSeenAt: new Date(),
          ...(resolvedPhoto && !existingByEmail[0].customPhotoUrl
            ? { customPhotoUrl: resolvedPhoto, customAvatarUrl: resolvedPhoto }
            : {}),
        })
        .where(eq(users.uid, existingByEmail[0].uid))
        .returning();
      return {
        profile: sanitizeUserRow(updated[0], { isOwner: true }),
        sessionToken: createSignedSessionToken(
          updated[0].uid,
          updated[0].email,
          keepSignedIn
        ),
        keepSignedIn,
      };
    }

    const defaultPetState = {
      name: 'Mochi',
      hunger: 85,
      happiness: 90,
      energy: 90,
      accessory: 'bell-collar',
      stage: 1,
      ...(googleDisplayName && googleDisplayName.trim()
        ? { googleDisplayName: googleDisplayName.trim() }
        : {}),
    };

    // Never automatically use the user's Google account name as their arcade username.
    // Always set username: '' and usernameSetupCompleted: false so new users are redirected
    // to the dedicated Choose Your Username screen.
    const result = await db
      .insert(users)
      .values({
        uid,
        email: cleanEmail,
        username: '',
        usernameSetupCompleted: false,
        renameCards: 0,
        emailVerified: true,
        xp: 0,
        level: 1,
        coins: 0,
        streak: 1,
        presenceStatus: 'online',
        petState: JSON.stringify(defaultPetState),
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email: cleanEmail,
          emailVerified: true,
          presenceStatus: 'online',
          lastSeenAt: new Date(),
        },
      })
      .returning();

    return {
      profile: sanitizeUserRow(result[0], { isOwner: true }),
      sessionToken: createSignedSessionToken(result[0].uid, result[0].email, keepSignedIn),
      keepSignedIn,
    };
  } catch (error) {
    console.error('Database getOrCreateOAuthPlayerProfile failed:', error);
    throw new Error('Failed to load or create player profile.', { cause: error });
  }
}

/* ============================================================================
   COUPLE ACCOUNT PAIRING, TROPHY ROAD & SHARED COUPLE PROFILE
   ============================================================================ */

export async function getCoupleContextForUser(uid: string) {
  try {
    if (!uid) {
      return { activeCouple: null, pendingOutgoing: null, pendingIncoming: null };
    }
    const rawRows = await db
      .select()
      .from(couplePairings)
      .where(
        or(
          eq(couplePairings.requesterUid, uid),
          eq(couplePairings.partnerUid, uid)
        )
      )
      .orderBy(desc(couplePairings.updatedAt));

    // Automatically expire stale pending couple pairing records older than 24 hours
    const twentyFourHoursAgo = Date.now() - 24 * 60 * 60_000;
    const rows: (typeof couplePairings.$inferSelect)[] = [];
    for (const r of rawRows) {
      if (
        (r.status === 'pending_partner' || r.status === 'pending_requester_confirm') &&
        r.createdAt &&
        new Date(r.createdAt).getTime() < twentyFourHoursAgo
      ) {
        await db
          .update(couplePairings)
          .set({ status: 'unpaired', updatedAt: new Date() })
          .where(eq(couplePairings.id, r.id));
        rows.push({ ...r, status: 'unpaired' });
      } else {
        rows.push(r);
      }
    }

    const activeRow = rows.find((r) => r.status === 'active') || null;
    const pendingOutgoing = !activeRow
      ? rows.find(
          (r) =>
            r.requesterUid === uid &&
            (r.status === 'pending_partner' || r.status === 'pending_requester_confirm')
        ) || null
      : null;
    const pendingIncoming = !activeRow
      ? rows.find(
          (r) =>
            r.partnerUid === uid &&
            (r.status === 'pending_partner' || r.status === 'pending_requester_confirm')
        ) || null
      : null;

    async function hydrateUserWithPhoto(userRow: typeof users.$inferSelect | undefined) {
      if (!userRow) return null;
      const sanitized = sanitizeUserRow(userRow, { isOwner: userRow.uid === uid });
      if (!sanitized.customPhotoUrl) {
        const picRows = await db
          .select()
          .from(profilePictures)
          .where(eq(profilePictures.userUid, userRow.uid));
        if (picRows[0]?.imageDataUrl) {
          sanitized.customPhotoUrl = picRows[0].imageDataUrl;
        }
      }
      return sanitized;
    }

    async function enrichPairing(row: typeof couplePairings.$inferSelect | null) {
      if (!row) return null;
      const reqUserRows = await db
        .select()
        .from(users)
        .where(eq(users.uid, row.requesterUid));
      const partUserRows = row.partnerUid
        ? await db.select().from(users).where(eq(users.uid, row.partnerUid))
        : [];
      const reqProfile = await hydrateUserWithPhoto(reqUserRows[0]);
      const partProfile = await hydrateUserWithPhoto(partUserRows[0]);

      const combinedXp =
        row.coupleXp + (reqProfile?.xp || 0) + (partProfile?.xp || 0);
      const { level: combinedLevel } = calculateLevelFromXp(combinedXp);

      return {
        ...row,
        requesterProfile: reqProfile,
        partnerProfile: partProfile,
        combinedXp,
        combinedLevel,
      };
    }

    return {
      activeCouple: await enrichPairing(activeRow),
      pendingOutgoing: await enrichPairing(pendingOutgoing),
      pendingIncoming: await enrichPairing(pendingIncoming),
    };
  } catch (error) {
    console.error('Database getCoupleContextForUser failed:', error);
    throw new Error('Failed to load couple pairing status.', { cause: error });
  }
}

export async function activateCoupleRelationship(input: {
  pairingRowId: number;
  requesterUid: string;
  partnerUid: string;
}) {
  const { pairingRowId, requesterUid, partnerUid } = input;
  if (!requesterUid || !partnerUid) {
    throw new Error('Both partner user IDs are required to establish a couple pairing.');
  }
  if (requesterUid === partnerUid) {
    throw new Error('You cannot pair with your own account.');
  }

  const reqRows = await db.select().from(users).where(eq(users.uid, requesterUid));
  const partRows = await db.select().from(users).where(eq(users.uid, partnerUid));
  if (!reqRows.length || !partRows.length) {
    throw new Error('Both player accounts must exist to establish a couple pairing.');
  }
  const reqUser = reqRows[0];
  const partUser = partRows[0];

  // Check all active couples to enforce strictly one active couple per user
  const activeCouples = await db
    .select()
    .from(couplePairings)
    .where(eq(couplePairings.status, 'active'));

  // Check if these two users already have an active couple relationship with someone else
  const reqOtherActive = activeCouples.find(
    (c) =>
      (c.requesterUid === requesterUid || c.partnerUid === requesterUid) &&
      !(
        (c.requesterUid === requesterUid && c.partnerUid === partnerUid) ||
        (c.requesterUid === partnerUid && c.partnerUid === requesterUid)
      )
  );
  if (reqOtherActive) {
    throw new Error(
      `@${reqUser.username} is already in an active couple pairing with another player.`
    );
  }

  const partOtherActive = activeCouples.find(
    (c) =>
      (c.requesterUid === partnerUid || c.partnerUid === partnerUid) &&
      !(
        (c.requesterUid === requesterUid && c.partnerUid === partnerUid) ||
        (c.requesterUid === partnerUid && c.partnerUid === requesterUid)
      )
  );
  if (partOtherActive) {
    throw new Error(
      `@${partUser.username} is already in an active couple pairing with another player.`
    );
  }

  // Prevent duplicate active couples between the same two users
  const existingSameActive = activeCouples.find(
    (c) =>
      (c.requesterUid === requesterUid && c.partnerUid === partnerUid) ||
      (c.requesterUid === partnerUid && c.partnerUid === requesterUid)
  );
  if (existingSameActive) {
    throw new Error('These two accounts are already actively paired together.');
  }

  const targetRows = await db
    .select()
    .from(couplePairings)
    .where(eq(couplePairings.id, pairingRowId));
  if (!targetRows.length) {
    throw new Error('Pairing invitation record was not found.');
  }
  const targetRow = targetRows[0];

  if (
    targetRow.status !== 'pending_partner' &&
    targetRow.status !== 'pending_requester_confirm'
  ) {
    throw new Error(
      targetRow.status === 'active'
        ? 'This pairing invitation has already been accepted.'
        : 'This pairing invitation has expired or been cancelled.'
    );
  }

  const twentyFourHoursAgo = Date.now() - 24 * 60 * 60_000;
  if (
    targetRow.createdAt &&
    new Date(targetRow.createdAt).getTime() < twentyFourHoursAgo
  ) {
    await db
      .update(couplePairings)
      .set({ status: 'unpaired', updatedAt: new Date() })
      .where(eq(couplePairings.id, targetRow.id));
    throw new Error('This pairing invitation has expired.');
  }

  const reqName = reqUser.username || 'Partner A';
  const partName = partUser.username || 'Partner B';
  const todayStr = new Date().toISOString().slice(0, 10);

  // Activate the single shared authoritative Couple Profile with clean-slate stats (0 trophies, Level 1)
  const updated = await db
    .update(couplePairings)
    .set({
      requesterUid,
      partnerUid,
      requesterConfirmed: true,
      partnerConfirmed: true,
      status: 'active',
      coupleName: `${reqName} & ${partName}`,
      anniversaryDate: todayStr,
      coupleBio: 'Playing side by side in Her Little Arcade.',
      coupleBanner: targetRow.coupleBanner || 'twilight-lanterns',
      coupleTitle: 'Newborn Duo',
      coupleTrophies: 0,
      highestTrophies: 0,
      claimedTrophyMilestones: '[]',
      coupleXp: 45,
      coupleLevel: 1,
      coupleWins: 0,
      coupleLosses: 0,
      coupleDraws: 0,
      updatedAt: new Date(),
    })
    .where(eq(couplePairings.id, targetRow.id))
    .returning();

  const activatedRow = updated[0];

  // Clean up any other pending couple_pairings rows involving either partner
  const allPendingPairings = await db
    .select()
    .from(couplePairings)
    .where(
      or(
        eq(couplePairings.status, 'pending_partner'),
        eq(couplePairings.status, 'pending_requester_confirm')
      )
    );
  for (const p of allPendingPairings) {
    if (
      p.id !== activatedRow.id &&
      (p.requesterUid === requesterUid ||
        p.partnerUid === requesterUid ||
        p.requesterUid === partnerUid ||
        p.partnerUid === partnerUid)
    ) {
      await db
        .update(couplePairings)
        .set({ status: 'unpaired', updatedAt: new Date() })
        .where(eq(couplePairings.id, p.id));
    }
  }

  // Synchronize all pending couple_request invitations in gameInvitations
  const pendingInvites = await db
    .select()
    .from(gameInvitations)
    .where(
      and(
        eq(gameInvitations.inviteType, 'couple_request'),
        eq(gameInvitations.status, 'pending')
      )
    );

  for (const inv of pendingInvites) {
    const isBetweenPair =
      (inv.senderUid === requesterUid && inv.targetUid === partnerUid) ||
      (inv.senderUid === partnerUid && inv.targetUid === requesterUid);
    const involvesEither =
      inv.senderUid === requesterUid ||
      inv.targetUid === requesterUid ||
      inv.senderUid === partnerUid ||
      inv.targetUid === partnerUid;

    if (isBetweenPair) {
      await db
        .update(gameInvitations)
        .set({
          status: 'accepted',
          isRead: true,
          senderCoupleId: activatedRow.id,
          targetCoupleId: activatedRow.id,
          updatedAt: new Date(),
        })
        .where(eq(gameInvitations.id, inv.id));
    } else if (involvesEither) {
      await db
        .update(gameInvitations)
        .set({
          status: 'cancelled',
          updatedAt: new Date(),
        })
        .where(eq(gameInvitations.id, inv.id));
    }
  }

  // Send a real-time confirmation notification to the requester's Mailbox so both users get notified
  await db.insert(gameInvitations).values({
    inviteType: 'other',
    senderUid: partnerUid,
    senderUsername: partName,
    senderAvatar: partUser.avatar || 'kitsune',
    senderEquippedSkin: partUser.equippedSkin || 'skin-classic-notebook',
    senderCustomPhotoUrl: partUser.customPhotoUrl || '',
    senderCoupleId: activatedRow.id,
    senderCoupleName: activatedRow.coupleName,
    targetUid: requesterUid,
    targetUsername: reqName,
    targetCoupleId: activatedRow.id,
    targetCoupleName: activatedRow.coupleName,
    gameId: 'couple-pairing',
    roomCode: activatedRow.pairingCode,
    status: 'accepted',
    isRead: false,
    isDismissed: false,
    metadataJson: JSON.stringify({
      customTitle: 'Couple Pairing Activated!',
      pairingCode: activatedRow.pairingCode,
      pairingId: activatedRow.id,
      message: `@${partName} accepted your Couple Pairing Request! Your Shared Couple Profile (${activatedRow.coupleName}) is now active.`,
    }),
  });

  return activatedRow;
}

export async function createCouplePairingInvite(requesterUid: string) {
  try {
    const currentCtx = await getCoupleContextForUser(requesterUid);
    if (currentCtx.activeCouple) {
      throw new Error('You already have an active couple pairing. Unpair first to create a new invite.');
    }

    if (currentCtx.pendingOutgoing) {
      await db
        .update(couplePairings)
        .set({ status: 'unpaired', updatedAt: new Date() })
        .where(eq(couplePairings.id, currentCtx.pendingOutgoing.id));
    }

    let code = generateRandomCode(6);
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await db
        .select()
        .from(couplePairings)
        .where(eq(couplePairings.pairingCode, code));
      if (existing.length === 0) break;
      code = generateRandomCode(6);
    }

    const inserted = await db
      .insert(couplePairings)
      .values({
        pairingCode: code,
        requesterUid,
        partnerUid: '',
        requesterConfirmed: true,
        partnerConfirmed: false,
        status: 'pending_partner',
      })
      .returning();

    return inserted[0];
  } catch (error) {
    console.error('Database createCouplePairingInvite failed:', error);
    const msg = error instanceof Error ? error.message : 'Could not generate pairing code.';
    throw new Error(msg, { cause: error });
  }
}

export async function inspectCouplePairingInvite(actorUid: string, pairingCode: string) {
  try {
    const cleanCode = pairingCode.trim().toUpperCase();
    const rows = await db
      .select()
      .from(couplePairings)
      .where(eq(couplePairings.pairingCode, cleanCode));

    if (!rows.length) {
      throw new Error('No pairing invitation found with that code.');
    }
    const invite = rows[0];
    if (invite.status !== 'pending_partner') {
      throw new Error('This pairing code has already been used or cancelled.');
    }
    const twentyFourHoursAgo = Date.now() - 24 * 60 * 60_000;
    if (invite.createdAt && new Date(invite.createdAt).getTime() < twentyFourHoursAgo) {
      await db
        .update(couplePairings)
        .set({ status: 'unpaired', updatedAt: new Date() })
        .where(eq(couplePairings.id, invite.id));
      throw new Error('This pairing code has expired.');
    }
    if (invite.requesterUid === actorUid) {
      throw new Error('This is your own pairing code. Share it with your partner so they can enter it on their account.');
    }
    if (invite.partnerUid && invite.partnerUid !== actorUid) {
      throw new Error('This pairing code was sent to a specific player and cannot be claimed by another account.');
    }

    const reqRows = await db
      .select()
      .from(users)
      .where(eq(users.uid, invite.requesterUid));
    if (!reqRows.length) {
      throw new Error('The inviting player account no longer exists.');
    }

    const requesterProfile = sanitizeUserRow(reqRows[0]);
    if (!requesterProfile.customPhotoUrl) {
      const picRows = await db
        .select()
        .from(profilePictures)
        .where(eq(profilePictures.userUid, reqRows[0].uid));
      if (picRows[0]?.imageDataUrl) {
        requesterProfile.customPhotoUrl = picRows[0].imageDataUrl;
      }
    }

    return {
      pairingCode: invite.pairingCode,
      requesterProfile,
      status: invite.status,
    };
  } catch (error) {
    console.error('Database inspectCouplePairingInvite failed:', error);
    const msg = error instanceof Error ? error.message : 'Invalid pairing code.';
    throw new Error(msg, { cause: error });
  }
}

export async function acceptCouplePairingInvite(partnerUid: string, pairingCode: string) {
  try {
    const cleanCode = pairingCode.trim().toUpperCase();
    const rows = await db
      .select()
      .from(couplePairings)
      .where(eq(couplePairings.pairingCode, cleanCode));

    if (!rows.length) {
      throw new Error('No pairing invitation found with that code.');
    }
    const invite = rows[0];
    if (invite.requesterUid === partnerUid) {
      throw new Error('You cannot pair with your own account.');
    }
    if (invite.partnerUid && invite.partnerUid !== partnerUid) {
      throw new Error('Forbidden: This pairing invitation was sent to another user.');
    }
    if (invite.status !== 'pending_partner' && invite.status !== 'pending_requester_confirm') {
      throw new Error(
        invite.status === 'active'
          ? 'This pairing code has already been accepted.'
          : 'This pairing code is no longer open for acceptance.'
      );
    }

    return await activateCoupleRelationship({
      pairingRowId: invite.id,
      requesterUid: invite.requesterUid,
      partnerUid,
    });
  } catch (error) {
    console.error('Database acceptCouplePairingInvite failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to accept pairing invitation.';
    throw new Error(msg, { cause: error });
  }
}

export async function confirmCouplePairingFinal(requesterUid: string, pairingCode: string) {
  try {
    const cleanCode = pairingCode.trim().toUpperCase();
    const rows = await db
      .select()
      .from(couplePairings)
      .where(eq(couplePairings.pairingCode, cleanCode));

    if (!rows.length) {
      throw new Error('Pairing record not found.');
    }
    const invite = rows[0];
    if (invite.requesterUid !== requesterUid && invite.partnerUid !== requesterUid) {
      throw new Error('Only a participant of the invite can confirm the pairing.');
    }
    if (invite.status === 'active') {
      return invite;
    }
    if (!invite.partnerUid) {
      throw new Error('Your partner must accept the pairing code before confirmation.');
    }

    return await activateCoupleRelationship({
      pairingRowId: invite.id,
      requesterUid: invite.requesterUid,
      partnerUid: invite.partnerUid,
    });
  } catch (error) {
    console.error('Database confirmCouplePairingFinal failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to confirm couple pairing.';
    throw new Error(msg, { cause: error });
  }
}

export async function cancelCouplePairingInvite(actorUid: string, pairingCode?: string) {
  try {
    const cleanCode = pairingCode ? pairingCode.trim().toUpperCase() : '';
    const pendingRows = await db
      .select()
      .from(couplePairings)
      .where(
        and(
          eq(couplePairings.requesterUid, actorUid),
          or(
            eq(couplePairings.status, 'pending_partner'),
            eq(couplePairings.status, 'pending_requester_confirm')
          )
        )
      );

    for (const r of pendingRows) {
      if (!cleanCode || r.pairingCode === cleanCode) {
        await db
          .update(couplePairings)
          .set({ status: 'unpaired', updatedAt: new Date() })
          .where(eq(couplePairings.id, r.id));

        await db
          .update(gameInvitations)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(
            and(
              eq(gameInvitations.inviteType, 'couple_request'),
              eq(gameInvitations.roomCode, r.pairingCode),
              eq(gameInvitations.status, 'pending')
            )
          );
      }
    }

    return {
      cancelled: true,
      coupleContext: await getCoupleContextForUser(actorUid),
    };
  } catch (error) {
    console.error('Database cancelCouplePairingInvite failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to cancel pairing invite.';
    throw new Error(msg, { cause: error });
  }
}

export async function updateSharedCoupleProfile(
  actorUid: string,
  updates: {
    coupleName?: string;
    anniversaryDate?: string;
    coupleBio?: string;
    coupleBanner?: string;
    coupleTitle?: string;
  }
) {
  try {
    const ctx = await getCoupleContextForUser(actorUid);
    if (!ctx.activeCouple) {
      throw new Error('You do not have an active couple pairing to update.');
    }
    const c = ctx.activeCouple;
    const rows = await db
      .update(couplePairings)
      .set({
        coupleName: updates.coupleName !== undefined ? updates.coupleName.trim() : c.coupleName,
        anniversaryDate: updates.anniversaryDate !== undefined ? updates.anniversaryDate.trim() : c.anniversaryDate,
        coupleBio: updates.coupleBio !== undefined ? updates.coupleBio.trim() : c.coupleBio,
        coupleBanner: updates.coupleBanner !== undefined ? updates.coupleBanner : c.coupleBanner,
        coupleTitle: updates.coupleTitle !== undefined ? updates.coupleTitle : c.coupleTitle,
        updatedAt: new Date(),
      })
      .where(eq(couplePairings.id, c.id))
      .returning();

    return rows[0];
  } catch (error) {
    console.error('Database updateSharedCoupleProfile failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to update couple profile.';
    throw new Error(msg, { cause: error });
  }
}

export async function claimCoupleTrophyMilestone(actorUid: string, milestoneId: string) {
  try {
    const ctx = await getCoupleContextForUser(actorUid);
    if (!ctx.activeCouple || ctx.activeCouple.status !== 'active') {
      throw new Error('You must have an active Couple Pairing to claim Trophy Road milestones.');
    }
    const c = ctx.activeCouple;
    const milestone = TROPHY_ROAD_MILESTONES.find((m) => m.id === milestoneId);
    if (!milestone) {
      throw new Error('Trophy Road milestone not found.');
    }

    const bestTrophies = Math.max(c.coupleTrophies || 0, c.highestTrophies || 0);
    if (bestTrophies < milestone.trophiesRequired) {
      throw new Error(
        `Your couple needs ${milestone.trophiesRequired} Trophies in 2v2 matches to unlock ${milestone.rewardName} (current: ${bestTrophies} Trophies).`
      );
    }

    const claimedList: string[] = (() => {
      try {
        return JSON.parse(c.claimedTrophyMilestones || '[]');
      } catch {
        return [];
      }
    })();

    if (claimedList.includes(milestone.id)) {
      throw new Error('This Trophy Road milestone reward has already been claimed by your couple.');
    }

    const nextClaimed = Array.from(new Set([...claimedList, milestone.id]));
    const nextTitle =
      milestone.rewardType === 'title' ? milestone.rewardCode : c.coupleTitle || milestone.title;
    const nextBanner =
      milestone.rewardType === 'banner' ? milestone.rewardCode : c.coupleBanner;

    const updatedCouple = await db
      .update(couplePairings)
      .set({
        claimedTrophyMilestones: JSON.stringify(nextClaimed),
        coupleTitle: nextTitle,
        coupleBanner: nextBanner,
        updatedAt: new Date(),
      })
      .where(eq(couplePairings.id, c.id))
      .returning();

    // Unlock the reward code on both partners' individual accounts
    for (const memberUid of [c.requesterUid, c.partnerUid]) {
      if (!memberUid) continue;
      const uRows = await db.select().from(users).where(eq(users.uid, memberUid));
      if (uRows[0]) {
        const currentUnlocked: string[] = (() => {
          try {
            return JSON.parse(uRows[0].unlockedItems || '[]');
          } catch {
            return [];
          }
        })();
        const updatedUnlocked = Array.from(
          new Set([...currentUnlocked, milestone.id, milestone.rewardCode])
        );
        await db
          .update(users)
          .set({ unlockedItems: JSON.stringify(updatedUnlocked) })
          .where(eq(users.uid, memberUid));
      }
    }

    return updatedCouple[0];
  } catch (error) {
    console.error('Database claimCoupleTrophyMilestone failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to claim Trophy Road reward.';
    throw new Error(msg, { cause: error });
  }
}

export async function unpairCoupleAccounts(actorUid: string) {
  try {
    const rows = await db
      .select()
      .from(couplePairings)
      .where(
        and(
          or(
            eq(couplePairings.requesterUid, actorUid),
            eq(couplePairings.partnerUid, actorUid)
          ),
          or(
            eq(couplePairings.status, 'active'),
            eq(couplePairings.status, 'pending_partner'),
            eq(couplePairings.status, 'pending_requester_confirm')
          )
        )
      );

    const actorRows = await db.select().from(users).where(eq(users.uid, actorUid));
    const actorName = actorRows[0]?.username || 'Your partner';

    for (const r of rows) {
      await db
        .update(couplePairings)
        .set({ status: 'unpaired', updatedAt: new Date() })
        .where(eq(couplePairings.id, r.id));

      // Cancel any 2v2 couple team lobbies for this couple
      await db
        .update(coupleTeamLobbies)
        .set({
          partnerInviteStatus: 'none',
          hostReady: false,
          partnerReady: false,
          updatedAt: new Date(),
        })
        .where(eq(coupleTeamLobbies.coupleId, r.id));

      // Cancel any active matchmaking queue entries for this couple
      await db
        .update(matchmakingQueue)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(
          and(
            eq(matchmakingQueue.coupleId, r.id),
            or(
              eq(matchmakingQueue.status, 'searching'),
              eq(matchmakingQueue.status, 'match_starting')
            )
          )
        );

      // Cancel any pending couple_request invitations tied to this pairing code
      if (r.pairingCode) {
        await db
          .update(gameInvitations)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(
            and(
              eq(gameInvitations.roomCode, r.pairingCode),
              eq(gameInvitations.status, 'pending')
            )
          );
      }

      // If this was an active couple, notify the other partner in real time
      if (r.status === 'active') {
        const otherUid = r.requesterUid === actorUid ? r.partnerUid : r.requesterUid;
        if (otherUid) {
          const otherRows = await db.select().from(users).where(eq(users.uid, otherUid));
          const otherName = otherRows[0]?.username || 'Partner';
          await db.insert(gameInvitations).values({
            inviteType: 'other',
            senderUid: actorUid,
            senderUsername: actorName,
            senderAvatar: actorRows[0]?.avatar || 'kitsune',
            senderEquippedSkin: actorRows[0]?.equippedSkin || 'skin-classic-notebook',
            senderCustomPhotoUrl: actorRows[0]?.customPhotoUrl || '',
            senderCoupleId: 0,
            senderCoupleName: '',
            targetUid: otherUid,
            targetUsername: otherName,
            targetCoupleId: 0,
            targetCoupleName: '',
            gameId: 'couple-pairing',
            roomCode: r.pairingCode,
            status: 'cancelled',
            isRead: false,
            isDismissed: false,
            metadataJson: JSON.stringify({
              customTitle: 'Couple Pairing Ended',
              pairingCode: r.pairingCode,
              pairingId: r.id,
              message: `@${actorName} unpaired from your Shared Couple Profile. Your individual account, coins, and match history remain intact.`,
            }),
          });
        }
      }
    }

    return { unpaired: true };
  } catch (error) {
    console.error('Database unpairCoupleAccounts failed:', error);
    throw new Error('Failed to unpair couple accounts.', { cause: error });
  }
}

/* ============================================================================
   DAILY (24H), WEEKLY (7D) & MONTHLY (1M) CHALLENGES + SEASONAL LEADERBOARD
   ============================================================================ */

export async function syncAndEvaluatePlayerChallenges(uid: string) {
  if (!uid) {
    return {
      activeChallenges: [],
      challengeHistory: [],
      periodWindows: {
        daily: getChallengePeriodWindow('daily'),
        weekly: getChallengePeriodWindow('weekly'),
        monthly: getChallengePeriodWindow('monthly'),
      },
    };
  }

  const now = new Date();
  const periodWindows = {
    daily: getChallengePeriodWindow('daily', now),
    weekly: getChallengePeriodWindow('weekly', now),
    monthly: getChallengePeriodWindow('monthly', now),
  };

  const userRecords = await db
    .select()
    .from(gameRecords)
    .where(eq(gameRecords.userUid, uid))
    .orderBy(desc(gameRecords.createdAt));

  let existingRows = await db
    .select()
    .from(dailyChallenges)
    .where(eq(dailyChallenges.userUid, uid))
    .orderBy(desc(dailyChallenges.updatedAt));

  const activeChallengesOut = [];

  for (const ch of ARCADE_CHALLENGE_CATALOG) {
    const winInfo = periodWindows[ch.periodType];
    const startMs = new Date(winInfo.startsAtIso).getTime();
    const endMs = new Date(winInfo.endsAtIso).getTime();

    // Filter verified gameRecords within this challenge's active period window
    const periodRecords = userRecords.filter((r) => {
      const ts = r.createdAt ? new Date(r.createdAt).getTime() : 0;
      return ts >= startMs && ts < endMs;
    });

    let verifiedCount = 0;
    if (ch.metricType === 'specific_games') {
      const allowed = ch.eligibleGameIds || [ch.gameId];
      verifiedCount = periodRecords.filter((r) => allowed.includes(r.gameId)).length;
    } else if (ch.metricType === 'any_matches_played') {
      verifiedCount = periodRecords.length;
    } else if (ch.metricType === 'any_wins') {
      verifiedCount = periodRecords.filter(
        (r) => r.result === 'win' || r.result === 'completed'
      ).length;
    } else if (ch.metricType === 'single_matches') {
      verifiedCount = periodRecords.filter((r) => r.mode === 'single').length;
    } else if (ch.metricType === 'multiplayer_1v1_matches') {
      verifiedCount = periodRecords.filter((r) => r.mode === '1v1').length;
    } else if (ch.metricType === 'multiplayer_2v2_matches') {
      verifiedCount = periodRecords.filter(
        (r) => r.mode === '2v2' || r.mode === '2v2_couple'
      ).length;
    } else if (ch.metricType === 'multiplayer_2v2_wins') {
      verifiedCount = periodRecords.filter(
        (r) =>
          (r.mode === '2v2' || r.mode === '2v2_couple') &&
          (r.result === 'win' || r.result === 'completed')
      ).length;
    } else if (ch.metricType === 'high_score_200') {
      verifiedCount = periodRecords.filter((r) => (r.score || 0) >= 200).length;
    }

    let currentRow = existingRows.find(
      (r) => r.challengeKey === ch.key && r.periodKey === winInfo.periodKey
    );

    if (!currentRow) {
      const initialProgress = Math.min(ch.target, verifiedCount);
      const isCompleted = initialProgress >= ch.target ? 1 : 0;
      const inserted = await db
        .insert(dailyChallenges)
        .values({
          userUid: uid,
          challengeKey: ch.key,
          periodType: ch.periodType,
          periodKey: winInfo.periodKey,
          progress: initialProgress,
          target: ch.target,
          completed: isCompleted,
          claimed: 0,
          xpAwarded: 0,
          updatedAt: now,
        })
        .returning();
      currentRow = inserted[0];
      existingRows = [currentRow, ...existingRows];
    } else {
      const nextProgress = Math.min(
        ch.target,
        Math.max(currentRow.progress || 0, verifiedCount)
      );
      const nextCompleted = nextProgress >= ch.target ? 1 : currentRow.completed || 0;
      if (
        nextProgress !== currentRow.progress ||
        nextCompleted !== currentRow.completed
      ) {
        const updated = await db
          .update(dailyChallenges)
          .set({
            progress: nextProgress,
            target: ch.target,
            completed: nextCompleted,
            updatedAt: now,
          })
          .where(eq(dailyChallenges.id, currentRow.id))
          .returning();
        currentRow = updated[0] || currentRow;
      }
    }

    activeChallengesOut.push({
      ...ch,
      id: currentRow.id,
      dbId: currentRow.id,
      challengeKey: ch.key,
      periodKey: winInfo.periodKey,
      progress: currentRow.progress,
      target: ch.target,
      completed: Boolean(currentRow.claimed),
      objectiveCompleted: Boolean(currentRow.completed || currentRow.progress >= ch.target),
      claimed: Boolean(currentRow.claimed),
      xpAwarded: currentRow.xpAwarded || 0,
      keyRewardTier: ch.keyRewardTier,
      keyRewardCount: ch.keyRewardCount || 1,
      claimedAt: currentRow.claimedAt ? new Date(currentRow.claimedAt).toISOString() : null,
      startsAtIso: winInfo.startsAtIso,
      endsAtIso: winInfo.endsAtIso,
      expiresAtIso: winInfo.endsAtIso,
      remainingMs: winInfo.remainingMs,
      remainingLabel: winInfo.remainingLabel,
      scheduleLabel: winInfo.scheduleLabel,
    });
  }

  const catalogByKey = new Map(ARCADE_CHALLENGE_CATALOG.map((c) => [c.key, c]));
  const challengeHistory = existingRows
    .filter((r) => r.completed === 1 || r.claimed === 1)
    .slice(0, 40)
    .map((r) => {
      const def = catalogByKey.get(r.challengeKey);
      return {
        id: r.id,
        challengeKey: r.challengeKey,
        title: def?.title || r.challengeKey,
        periodType: (r.periodType || def?.periodType || 'daily') as 'daily' | 'weekly' | 'monthly',
        difficulty: def?.difficulty || 'Easy',
        periodKey: r.periodKey || 'legacy',
        progress: r.progress,
        target: r.target,
        completed: Boolean(r.completed),
        claimed: Boolean(r.claimed),
        xpAwarded: r.xpAwarded || def?.xpReward || 25,
        keyRewardTier: (r.keyRewardTier || def?.keyRewardTier || 'Common') as SkinRarity,
        keyAwardedCount: r.keyAwardedCount || def?.keyRewardCount || 1,
        claimedAt: r.claimedAt || r.updatedAt,
      };
    });

  return {
    activeChallenges: activeChallengesOut,
    challengeHistory,
    periodWindows,
  };
}

export async function recordPetCareChallengeIncrement(uid: string) {
  if (!uid) return;
  const now = new Date();
  const dailyWin = getChallengePeriodWindow('daily', now);
  const rows = await db
    .select()
    .from(dailyChallenges)
    .where(eq(dailyChallenges.userUid, uid));
  const petRow = rows.find(
    (r) => r.challengeKey === 'daily-pet-care' && r.periodKey === dailyWin.periodKey
  );
  if (!petRow) {
    await db.insert(dailyChallenges).values({
      userUid: uid,
      challengeKey: 'daily-pet-care',
      periodType: 'daily',
      periodKey: dailyWin.periodKey,
      progress: 1,
      target: 3,
      completed: 0,
      claimed: 0,
      xpAwarded: 0,
      updatedAt: now,
    });
  } else if (petRow.progress < petRow.target) {
    const nextProg = Math.min(petRow.target, petRow.progress + 1);
    await db
      .update(dailyChallenges)
      .set({
        progress: nextProg,
        completed: nextProg >= petRow.target ? 1 : petRow.completed,
        updatedAt: now,
      })
      .where(eq(dailyChallenges.id, petRow.id));
  }
}

export async function claimChallengeReward(uid: string, challengeKey: string) {
  try {
    const def = ARCADE_CHALLENGE_CATALOG.find((c) => c.key === challengeKey);
    if (!def) {
      throw new Error('Challenge definition not found.');
    }

    await syncAndEvaluatePlayerChallenges(uid);
    const winInfo = getChallengePeriodWindow(def.periodType);

    const rows = await db
      .select()
      .from(dailyChallenges)
      .where(eq(dailyChallenges.userUid, uid));

    const targetRow = rows.find(
      (r) => r.challengeKey === challengeKey && r.periodKey === winInfo.periodKey
    );

    if (!targetRow || (targetRow.progress < def.target && !targetRow.completed)) {
      throw new Error(
        `Challenge "${def.title}" is not yet complete (${targetRow?.progress || 0}/${def.target}). Complete the objective before claiming.`
      );
    }

    if (targetRow.claimed === 1) {
      throw new Error(
        `You have already claimed the reward for "${def.title}" in the current ${def.periodType} period (${winInfo.periodKey}).`
      );
    }

    const userRows = await db.select().from(users).where(eq(users.uid, uid));
    if (!userRows.length) {
      throw new Error('Player account not found.');
    }
    const user = userRows[0];

    const keyTier: SkinRarity = def.keyRewardTier || 'Common';
    const keyCount = def.keyRewardCount || 1;
    const keyInv = parseTierCountMap(user.keyInventoryJson);
    keyInv[keyTier] = (keyInv[keyTier] || 0) + keyCount;

    const now = new Date();
    await db
      .update(dailyChallenges)
      .set({
        completed: 1,
        claimed: 1,
        xpAwarded: def.xpReward,
        keyRewardTier: keyTier,
        keyAwardedCount: keyCount,
        claimedAt: now,
        updatedAt: now,
      })
      .where(eq(dailyChallenges.id, targetRow.id));

    // Award XP + Challenge Chest Key (0 Coins to preserve 2v2 coin economy rules)
    const beforeInfo = calculateLevelFromXp(user.xp || 0);
    const rawNextXp = Math.min(MAX_CUMULATIVE_XP, (user.xp || 0) + def.xpReward);
    const afterInfo = calculateLevelFromXp(rawNextXp);

    const updatedUserRows = await db
      .update(users)
      .set({
        xp: afterInfo.clampedTotalXp,
        level: afterInfo.level,
        keyInventoryJson: JSON.stringify(keyInv),
        lastSeenAt: now,
      })
      .where(eq(users.uid, uid))
      .returning();

    await db.insert(xpTransactions).values({
      userUid: uid,
      amount: afterInfo.clampedTotalXp - beforeInfo.clampedTotalXp,
      xpBefore: beforeInfo.clampedTotalXp,
      xpAfter: afterInfo.clampedTotalXp,
      levelBefore: beforeInfo.level,
      levelAfter: afterInfo.level,
      txType: 'challenge_reward',
      referenceId: `${def.key}:${winInfo.periodKey}`,
      description: `Completed ${def.periodType} challenge "${def.title}"`,
    });

    await db.insert(itemTransactions).values({
      userUid: uid,
      txType: 'challenge_key_reward',
      itemCategory: 'key',
      itemId: `key-${keyTier.toLowerCase()}`,
      itemName: `${keyTier} Key`,
      rarity: keyTier,
      quantityDelta: keyCount,
      coinsDelta: 0,
      wasDuplicate: false,
      description: `Earned ${keyCount}x ${keyTier} Key from "${def.title}"`,
    });

    const synced = await syncAndEvaluatePlayerChallenges(uid);

    return {
      profile: sanitizeUserRow(updatedUserRows[0]),
      xpAwarded: afterInfo.clampedTotalXp - beforeInfo.clampedTotalXp,
      keyRewardTier: keyTier,
      keyAwardedCount: keyCount,
      challengeKey: def.key,
      periodKey: winInfo.periodKey,
      ...synced,
    };
  } catch (error) {
    console.error('Database claimChallengeReward failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to claim challenge reward.';
    throw new Error(msg, { cause: error });
  }
}

export function parseSeasonalBracketConfig(rawJson: string | undefined | null): SeasonalBracketConfig {
  try {
    const parsed = JSON.parse(rawJson || '{}');
    return {
      seasonDurationDays: Number(parsed.seasonDurationDays || DEFAULT_SEASONAL_BRACKET_CONFIG.seasonDurationDays),
      rank4BaseCoins: Number(parsed.rank4BaseCoins || DEFAULT_SEASONAL_BRACKET_CONFIG.rank4BaseCoins),
      minEligibleCoins: Number(parsed.minEligibleCoins || DEFAULT_SEASONAL_BRACKET_CONFIG.minEligibleCoins),
      curveExponent: Number(parsed.curveExponent || DEFAULT_SEASONAL_BRACKET_CONFIG.curveExponent),
    };
  } catch {
    return { ...DEFAULT_SEASONAL_BRACKET_CONFIG };
  }
}

export async function ensureActiveSeasonAndCheckRollover() {
  const allSeasons = await db
    .select()
    .from(seasons)
    .orderBy(desc(seasons.seasonNumber));

  const now = new Date();
  let activeSeason = allSeasons.find((s) => s.status === 'active') || null;

  if (!activeSeason) {
    const nextSeasonNumber = (allSeasons[0]?.seasonNumber || 0) + 1;
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const startsAt =
      nextSeasonNumber === 1
        ? new Date(Date.UTC(year, month, 1, 0, 0, 0, 0))
        : now;
    const endsAt =
      nextSeasonNumber === 1
        ? new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0))
        : new Date(now.getTime() + DEFAULT_SEASONAL_BRACKET_CONFIG.seasonDurationDays * 86400000);

    const inserted = await db
      .insert(seasons)
      .values({
        seasonNumber: nextSeasonNumber,
        title: `Season ${nextSeasonNumber} · Starlight Sketchbook Cup`,
        status: 'active',
        startsAt,
        endsAt,
        bracketConfigJson: JSON.stringify(DEFAULT_SEASONAL_BRACKET_CONFIG),
        isTransitioning: false,
      })
      .returning();
    activeSeason = inserted[0];
  }

  // Automatic season-end check: if the active season's endsAt has passed, execute rollover atomically
  if (
    activeSeason &&
    activeSeason.status === 'active' &&
    !activeSeason.isTransitioning &&
    now.getTime() >= new Date(activeSeason.endsAt).getTime()
  ) {
    const rolled = await executeSeasonEndRollover(activeSeason.id);
    if (rolled?.newSeason) {
      activeSeason = rolled.newSeason;
    }
  }

  return activeSeason;
}

export async function executeSeasonEndRollover(seasonId: number) {
  const seasonRows = await db.select().from(seasons).where(eq(seasons.id, seasonId));
  if (!seasonRows.length) {
    throw new Error('Season record not found.');
  }
  const targetSeason = seasonRows[0];
  if (targetSeason.status !== 'active' || targetSeason.isTransitioning) {
    return null;
  }

  // Acquire atomic transition lock
  await db
    .update(seasons)
    .set({ isTransitioning: true })
    .where(eq(seasons.id, targetSeason.id));

  try {
    const config = parseSeasonalBracketConfig(targetSeason.bracketConfigJson);
    const allUsers = await db.select().from(users);
    const userByUid = new Map(allUsers.map((u) => [u.uid, u]));

    const allActiveCouples = await db
      .select()
      .from(couplePairings)
      .where(eq(couplePairings.status, 'active'))
      .orderBy(desc(couplePairings.coupleTrophies), desc(couplePairings.coupleWins));

    // Eligible couples have > 0 active seasonal trophies
    const eligibleCouples = allActiveCouples.filter((c) => (c.coupleTrophies || 0) > 0);
    const bracket = computeDynamicSeasonalBracket(
      eligibleCouples.map((c) => ({
        id: c.id,
        coupleName: c.coupleName || `Couple #${c.pairingCode}`,
        coupleTrophies: c.coupleTrophies || 0,
      })),
      config
    );

    const existingStandings = await db
      .select()
      .from(seasonStandings)
      .where(eq(seasonStandings.seasonId, targetSeason.id));
    const existingKeys = new Set(existingStandings.map((s) => s.rewardKey));

    const top1Skin = ARCADE_SKINS.find((s) => s.seasonExclusiveRank === 1)!;
    const top2Skin = ARCADE_SKINS.find((s) => s.seasonExclusiveRank === 2)!;
    const top3Skin = ARCADE_SKINS.find((s) => s.seasonExclusiveRank === 3)!;

    const savedStandings = [];

    for (let idx = 0; idx < eligibleCouples.length; idx++) {
      const couple = eligibleCouples[idx];
      const rank = idx + 1;
      const rewardKey = `season-${targetSeason.seasonNumber}-couple-${couple.id}`;
      if (existingKeys.has(rewardKey)) continue;

      let skinRewardId = '';
      let skinRarity = '';
      let coinReward = 0;

      if (rank === 1) {
        skinRewardId = top1Skin.id;
        skinRarity = top1Skin.rarity;
      } else if (rank === 2) {
        skinRewardId = top2Skin.id;
        skinRarity = top2Skin.rarity;
      } else if (rank === 3) {
        skinRewardId = top3Skin.id;
        skinRarity = top3Skin.rarity;
      } else {
        coinReward = bracket.perRankCoinMap[rank] || 0;
      }

      const reqUser = userByUid.get(couple.requesterUid);
      const partUser = couple.partnerUid ? userByUid.get(couple.partnerUid) : undefined;

      const insertedStanding = await db
        .insert(seasonStandings)
        .values({
          seasonId: targetSeason.id,
          seasonNumber: targetSeason.seasonNumber,
          rank,
          coupleId: couple.id,
          coupleName:
            couple.coupleName ||
            `${reqUser?.username || 'Partner 1'} & ${partUser?.username || 'Partner 2'}`,
          requesterUid: couple.requesterUid,
          requesterUsername: reqUser?.username || 'Partner 1',
          partnerUid: couple.partnerUid || '',
          partnerUsername: partUser?.username || 'Partner 2',
          finalTrophies: couple.coupleTrophies || 0,
          coupleWins: couple.coupleWins || 0,
          coupleLosses: couple.coupleLosses || 0,
          coupleDraws: couple.coupleDraws || 0,
          skinRewardId,
          skinRarity,
          coinReward,
          rewardKey,
        })
        .returning();

      savedStandings.push(insertedStanding[0]);

      // Distribute seasonal reward to both partners idempotently
      for (const partnerUid of [couple.requesterUid, couple.partnerUid]) {
        if (!partnerUid) continue;
        const freshRows = await db.select().from(users).where(eq(users.uid, partnerUid));
        if (!freshRows.length) continue;
        const pUser = freshRows[0];

        if (skinRewardId) {
          let unlockedList: string[] = [];
          try {
            unlockedList = JSON.parse(pUser.unlockedItems || '[]');
          } catch {
            unlockedList = [];
          }
          const seasonBadgeCode = `season-${targetSeason.seasonNumber}-rank-${rank}-${skinRewardId}`;
          const nextUnlocked = Array.from(
            new Set([...unlockedList, skinRewardId, seasonBadgeCode])
          );
          const nextEquipped =
            !pUser.equippedSkin || pUser.equippedSkin === 'skin-classic-notebook'
              ? skinRewardId
              : pUser.equippedSkin;

          await db
            .update(users)
            .set({
              unlockedItems: JSON.stringify(nextUnlocked),
              equippedSkin: nextEquipped,
            })
            .where(eq(users.uid, partnerUid));
        }

        if (coinReward > 0) {
          const nextCoins = (pUser.coins || 0) + coinReward;
          await db
            .update(users)
            .set({
              coins: nextCoins,
            })
            .where(eq(users.uid, partnerUid));

          await db.insert(coinTransactions).values({
            userUid: partnerUid,
            coupleId: couple.id,
            amount: coinReward,
            balanceAfter: nextCoins,
            txType: 'seasonal_leaderboard_reward',
            referenceId: `${rewardKey}-${partnerUid}`,
            description: `Season ${targetSeason.seasonNumber} Rank #${rank} Couple Leaderboard Reward (${couple.coupleName})`,
          });
        }
      }

      if (skinRewardId) {
        await db
          .update(couplePairings)
          .set({
            equippedCoupleSkin: skinRewardId,
            updatedAt: new Date(),
          })
          .where(eq(couplePairings.id, couple.id));
      }
    }

    // Reset EVERY active couple's seasonal coupleTrophies to 0 while preserving highestTrophies and lifetime stats
    for (const c of allActiveCouples) {
      await db
        .update(couplePairings)
        .set({
          highestTrophies: Math.max(c.highestTrophies || 0, c.coupleTrophies || 0),
          coupleTrophies: 0,
          updatedAt: new Date(),
        })
        .where(eq(couplePairings.id, c.id));
    }

    const now = new Date();
    await db
      .update(seasons)
      .set({
        status: 'completed',
        isTransitioning: false,
        completedAt: now,
      })
      .where(eq(seasons.id, targetSeason.id));

    const nextSeasonNumber = targetSeason.seasonNumber + 1;
    const seasonThemes = [
      'Starlight Sketchbook Cup',
      'Clockwork Constellation Cup',
      'Moonlit Lantern Regatta',
      'Velvet Observatory Championship',
    ];
    const nextTitle = `Season ${nextSeasonNumber} · ${
      seasonThemes[(nextSeasonNumber - 1) % seasonThemes.length]
    }`;
    const nextEndsAt = new Date(
      now.getTime() + Math.max(1, config.seasonDurationDays) * 86400000
    );

    const newSeasonRows = await db
      .insert(seasons)
      .values({
        seasonNumber: nextSeasonNumber,
        title: nextTitle,
        status: 'active',
        startsAt: now,
        endsAt: nextEndsAt,
        bracketConfigJson: JSON.stringify(config),
        isTransitioning: false,
      })
      .returning();

    return {
      completedSeason: targetSeason,
      newSeason: newSeasonRows[0],
      standingsSaved: savedStandings.length,
    };
  } catch (error) {
    await db
      .update(seasons)
      .set({ isTransitioning: false })
      .where(eq(seasons.id, targetSeason.id));
    throw error;
  }
}

export async function updateSeasonalBracketConfig(
  actorUid: string,
  updates: Partial<SeasonalBracketConfig>
) {
  const activeSeason = await ensureActiveSeasonAndCheckRollover();
  if (!activeSeason) {
    throw new Error('No active season found.');
  }
  const currentConfig = parseSeasonalBracketConfig(activeSeason.bracketConfigJson);
  const nextConfig: SeasonalBracketConfig = {
    seasonDurationDays: Math.max(
      1,
      Math.min(90, Number(updates.seasonDurationDays ?? currentConfig.seasonDurationDays))
    ),
    rank4BaseCoins: Math.max(
      50,
      Math.min(5000, Number(updates.rank4BaseCoins ?? currentConfig.rank4BaseCoins))
    ),
    minEligibleCoins: Math.max(
      10,
      Math.min(2000, Number(updates.minEligibleCoins ?? currentConfig.minEligibleCoins))
    ),
    curveExponent: Math.max(
      0.5,
      Math.min(3, Number(updates.curveExponent ?? currentConfig.curveExponent))
    ),
  };
  if (nextConfig.minEligibleCoins > nextConfig.rank4BaseCoins) {
    nextConfig.minEligibleCoins = nextConfig.rank4BaseCoins;
  }

  const updated = await db
    .update(seasons)
    .set({
      bracketConfigJson: JSON.stringify(nextConfig),
    })
    .where(eq(seasons.id, activeSeason.id))
    .returning();

  return {
    season: updated[0],
    bracketConfig: nextConfig,
  };
}

export async function concludeActiveSeasonNow(actorUid: string) {
  const activeSeason = await ensureActiveSeasonAndCheckRollover();
  if (!activeSeason) {
    throw new Error('No active season to conclude.');
  }
  const result = await executeSeasonEndRollover(activeSeason.id);
  return result;
}

/* ============================================================================
   BOOTSTRAP & LEADERBOARD DATA (STRICT ZERO-MOCK + COUPLE TROPHY LEADERBOARD)
   ============================================================================ */

export async function getArcadeBootstrapData(activeUid?: string) {
  try {
    // 1. Ensure active competitive season exists & automatically process rollover if season timer expired
    const activeSeason = await ensureActiveSeasonAndCheckRollover();
    const bracketConfig = parseSeasonalBracketConfig(activeSeason?.bracketConfigJson);

    const allUserRows = await db.select().from(users).orderBy(desc(users.xp));
    const allProfilePics = await db.select().from(profilePictures);
    const photoByUid = new Map(
      allProfilePics
        .filter((p) => p.imageDataUrl && p.imageDataUrl.trim().length > 0)
        .map((p) => [p.userUid, p.imageDataUrl])
    );

    const sanitizedPlayers = allUserRows.map((u) => {
      const fallbackPhoto =
        u.customPhotoUrl || u.customAvatarUrl || photoByUid.get(u.uid) || '';
      const rowWithPhoto =
        fallbackPhoto && fallbackPhoto !== u.customPhotoUrl
          ? { ...u, customPhotoUrl: fallbackPhoto }
          : u;
      return sanitizeUserRow(rowWithPhoto, {
        isOwner: Boolean(activeUid && u.uid === activeUid),
      });
    });
    const userByUid = new Map(sanitizedPlayers.map((p) => [p.uid, p]));

    const activeCouplesRaw = await db
      .select()
      .from(couplePairings)
      .where(eq(couplePairings.status, 'active'))
      .orderBy(desc(couplePairings.coupleTrophies), desc(couplePairings.coupleWins))
      .limit(50);

    const recentRecords = await db
      .select()
      .from(gameRecords)
      .orderBy(desc(gameRecords.createdAt))
      .limit(120);

    const nowMs = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

    // Enrich couples with both partners' usernames, avatars, equipped skins, and period trophy deltas
    const enrichedCouplesLeaderboard = activeCouplesRaw.map((c) => {
      const partnerA = userByUid.get(c.requesterUid) || null;
      const partnerB = c.partnerUid ? userByUid.get(c.partnerUid) || null : null;

      // Deduplicate 2v2 match records by matchKey or timestamp bucket for weekly/monthly trophy sums
      const seenMatchKeys = new Set<string>();
      let weeklyTrophies = 0;
      let monthlyTrophies = 0;

      for (const rec of recentRecords) {
        if (rec.coupleId !== c.id || (rec.mode !== '2v2' && rec.mode !== '2v2_couple')) continue;
        const dedupKey = rec.matchKey || `${rec.gameId}-${rec.createdAt ? new Date(rec.createdAt).toISOString().slice(0, 16) : rec.id}`;
        if (seenMatchKeys.has(dedupKey)) continue;
        seenMatchKeys.add(dedupKey);

        const recTime = rec.createdAt ? new Date(rec.createdAt).getTime() : 0;
        const delta = Math.max(0, rec.trophiesDelta || 0);
        if (nowMs - recTime <= sevenDaysMs) {
          weeklyTrophies += delta;
        }
        if (nowMs - recTime <= thirtyDaysMs) {
          monthlyTrophies += delta;
        }
      }

      return {
        ...c,
        equippedCoupleSkin: c.equippedCoupleSkin || 'skin-classic-notebook',
        requesterProfile: partnerA,
        partnerProfile: partnerB,
        weeklyTrophies: weeklyTrophies || c.coupleTrophies,
        monthlyTrophies: monthlyTrophies || c.coupleTrophies,
      };
    });

    // Compute live Dynamic Seasonal Bracket based on actual eligible couples (coupleTrophies > 0)
    const eligibleSeasonalCouples = enrichedCouplesLeaderboard
      .filter((c) => (c.coupleTrophies || 0) > 0)
      .map((c) => ({
        id: c.id,
        coupleName:
          c.coupleName ||
          `${c.requesterProfile?.username || 'Partner 1'} & ${c.partnerProfile?.username || 'Partner 2'}`,
        coupleTrophies: c.coupleTrophies || 0,
      }));

    const dynamicBracket = computeDynamicSeasonalBracket(
      eligibleSeasonalCouples,
      bracketConfig
    );

    const allSeasons = await db
      .select()
      .from(seasons)
      .orderBy(desc(seasons.seasonNumber))
      .limit(12);

    const pastStandings = await db
      .select()
      .from(seasonStandings)
      .orderBy(desc(seasonStandings.seasonNumber), seasonStandings.rank)
      .limit(100);

    const seasonEndsAtMs = activeSeason?.endsAt
      ? new Date(activeSeason.endsAt).getTime()
      : nowMs + 30 * 86400000;
    const seasonRemainingMs = Math.max(0, seasonEndsAtMs - nowMs);
    const totalSec = Math.floor(seasonRemainingMs / 1000);
    const sDays = Math.floor(totalSec / 86400);
    const sHours = Math.floor((totalSec % 86400) / 3600);
    const sMins = Math.floor((totalSec % 3600) / 60);
    const seasonRemainingLabel =
      sDays > 0
        ? `${sDays}d ${sHours}h ${sMins}m`
        : sHours > 0
        ? `${sHours}h ${sMins}m`
        : `${sMins}m`;

    const activeRooms = await db
      .select()
      .from(rooms)
      .orderBy(desc(rooms.updatedAt))
      .limit(20);

    const coupleCtx = activeUid
      ? await getCoupleContextForUser(activeUid)
      : { activeCouple: null, pendingOutgoing: null, pendingIncoming: null };

    const partnerUid =
      coupleCtx.activeCouple?.requesterUid === activeUid
        ? coupleCtx.activeCouple?.partnerUid
        : coupleCtx.activeCouple?.requesterUid;

    const allCustomItems = await db
      .select()
      .from(personalizedContent)
      .orderBy(desc(personalizedContent.createdAt))
      .limit(60);

    const scopedCustomItems = activeUid
      ? allCustomItems.filter(
          (item) =>
            item.creatorUid === activeUid ||
            (partnerUid && item.creatorUid === partnerUid) ||
            (coupleCtx.activeCouple && item.coupleId === coupleCtx.activeCouple.id)
        )
      : [];

    const challengeBundle = activeUid
      ? await syncAndEvaluatePlayerChallenges(activeUid)
      : {
          activeChallenges: [],
          challengeHistory: [],
          periodWindows: {
            daily: getChallengePeriodWindow('daily'),
            weekly: getChallengePeriodWindow('weekly'),
            monthly: getChallengePeriodWindow('monthly'),
          },
        };

    const userCoinLedger = activeUid
      ? await db
          .select()
          .from(coinTransactions)
          .where(eq(coinTransactions.userUid, activeUid))
          .orderBy(desc(coinTransactions.createdAt))
          .limit(30)
      : [];

    const activeCoupleId = coupleCtx.activeCouple?.id || 0;
    const allRecentInvites = activeUid
      ? await db
          .select()
          .from(gameInvitations)
          .orderBy(desc(gameInvitations.createdAt))
          .limit(50)
      : [];

    const incomingInvitations = activeUid
      ? allRecentInvites.filter(
          (inv) =>
            inv.status === 'pending' &&
            (inv.targetUid === activeUid ||
              (activeCoupleId > 0 &&
                (inv.inviteType === '2v2' || inv.inviteType === 'party') &&
                inv.targetCoupleId === activeCoupleId))
        )
      : [];

    const fifteenMinutesAgo = Date.now() - 15 * 60_000;
    const outgoingInvitations = activeUid
      ? allRecentInvites.filter((inv) => {
          const isSender =
            inv.senderUid === activeUid ||
            (activeCoupleId > 0 && inv.inviteType === '2v2' && inv.senderCoupleId === activeCoupleId);
          if (!isSender) return false;
          if (inv.status === 'pending') return true;
          const updatedTs = inv.updatedAt ? new Date(inv.updatedAt).getTime() : Date.now();
          return updatedTs >= fifteenMinutesAgo;
        })
      : [];

    const userChestOpenings = activeUid
      ? await db
          .select()
          .from(chestOpenings)
          .where(eq(chestOpenings.userUid, activeUid))
          .orderBy(desc(chestOpenings.createdAt))
          .limit(25)
      : [];

    const recentPartyMatches = await db
      .select()
      .from(partyMatches)
      .orderBy(desc(partyMatches.createdAt))
      .limit(20);

    const mailboxBundle = activeUid
      ? await getMailboxForUser(activeUid)
      : { items: [], unreadCount: 0 };

    const coupleVoiceState = activeUid
      ? await getCoupleVoiceChatState(activeUid)
      : null;

    // Locate any active or lobby multiplayer room the user is currently participating in (for automatic reconnection on refresh)
    let activeUserRoom = null;
    if (activeUid) {
      const twoHoursAgoMs = Date.now() - 2 * 60 * 60 * 1000;
      for (const r of activeRooms) {
        if (r.status !== 'playing' && r.status !== 'lobby') continue;
        const updatedMs = r.updatedAt ? new Date(r.updatedAt).getTime() : Date.now();
        if (updatedMs < twoHoursAgoMs) continue;
        try {
          const rPlayers: RoomParticipantPayload[] = JSON.parse(r.playersJson || '[]');
          const rTeams: RoomCoupleTeamPayload[] = JSON.parse(r.teamsJson || '[]');
          const inPlayers = rPlayers.some((p) => p.uid === activeUid);
          const inTeams = rTeams.some((t) =>
            Array.isArray(t.members) && t.members.some((m) => m.uid === activeUid && m.joined !== false)
          );
          if (inPlayers || inTeams) {
            const hydratedPlayers = rPlayers.map((p) => {
              const liveU = userByUid.get(p.uid);
              return liveU
                ? {
                    ...p,
                    username: liveU.username,
                    avatar: liveU.avatar,
                    customPhotoUrl: liveU.customPhotoUrl || p.customPhotoUrl || '',
                    equippedSkin: liveU.equippedSkin || p.equippedSkin,
                    equippedBanner: liveU.equippedBanner || p.equippedBanner,
                    online: Boolean(liveU.isOnline),
                  }
                : p;
            });
            activeUserRoom = {
              ...r,
              playersJson: JSON.stringify(hydratedPlayers),
            };
            // Prefer 'playing' room over 'lobby' room if multiple exist
            if (r.status === 'playing') break;
          }
        } catch {
          // ignore malformed room json
        }
      }
    }

    return {
      players: sanitizedPlayers,
      couplesLeaderboard: enrichedCouplesLeaderboard,
      records: recentRecords.slice(0, 50),
      rooms: activeRooms,
      activeRoom: activeUserRoom,
      personalizedContent: scopedCustomItems,
      challenges: challengeBundle.activeChallenges,
      challengeHistory: challengeBundle.challengeHistory,
      challengePeriodWindows: challengeBundle.periodWindows,
      seasonState: {
        activeSeason: activeSeason
          ? {
              ...activeSeason,
              remainingMs: seasonRemainingMs,
              remainingLabel: seasonRemainingLabel,
              bracketConfig,
            }
          : null,
        dynamicBracket,
        pastSeasons: allSeasons.filter((s) => s.status === 'completed'),
        pastStandings,
      },
      coupleContext: coupleCtx,
      coinTransactions: userCoinLedger,
      chestOpenings: userChestOpenings,
      incomingInvitations,
      outgoingInvitations,
      partyMatches: recentPartyMatches,
      mailbox: mailboxBundle,
      coupleVoiceState,
    };
  } catch (error) {
    console.error('Database getArcadeBootstrapData failed:', error);
    throw new Error('Failed to load arcade state from database.', { cause: error });
  }
}

/* ============================================================================
   MULTIPLAYER ROOMS: CREATE ROOM, JOIN GROUP & PARTY GAMES (3-10 COUPLES)
   ============================================================================ */

export interface RoomParticipantPayload {
  uid: string;
  username: string;
  avatar: string;
  equippedSkin?: string;
  equippedBanner?: string;
  customPhotoUrl?: string;
  coupleId?: number;
  coupleName?: string;
  teamSlot?: number;
  ready: boolean;
  online: boolean;
}

export interface RoomCoupleTeamPayload {
  teamSlot: number;
  coupleId: number;
  coupleName: string;
  coupleBanner?: string;
  equippedCoupleSkin?: string;
  coupleTrophies?: number;
  score: number;
  bothJoined?: boolean;
  bothReady?: boolean;
  isDemoCouple?: boolean;
  members: {
    uid: string;
    username: string;
    avatar: string;
    equippedSkin?: string;
    equippedBanner?: string;
    customPhotoUrl?: string;
    joined?: boolean;
    ready?: boolean;
    online?: boolean;
    individualScore?: number;
  }[];
}

export interface RoomJoinRequestPayload {
  uid: string;
  username: string;
  avatar: string;
  coupleId?: number;
  coupleName?: string;
  requestedAt: string;
  status: 'pending' | 'approved' | 'declined';
}

export async function createValidatedMultiplayerRoom(input: {
  hostUid: string;
  gameId: string;
  mode: '1v1' | '2v2' | 'party';
  visibility?: 'public' | 'private';
  joinPolicy?: 'immediate' | 'approval_required';
  invitedUids?: string[];
  settings?: Record<string, unknown>;
  includePairedPartner?: boolean;
  internalAllow1v1?: boolean;
}) {
  try {
    // Enforce Partner-Only 1v1 rule: Create Room is removed from 1v1 mode unless created via direct Partner Challenge or 1v1 Partner Queue
    if (
      input.mode === '1v1' &&
      !input.internalAllow1v1 &&
      input.settings?.inviteMode !== 'partner_1v1' &&
      input.settings?.inviteMode !== 'username_1v1' &&
      input.settings?.matchmaking !== '1v1_paired_couple'
    ) {
      throw new Error(
        'Create Room has been removed from 1v1 mode. In 1v1, you compete strictly against your own paired partner—select a 1v1 game and click "Challenge Your Partner".'
      );
    }

    const hostRows = await db.select().from(users).where(eq(users.uid, input.hostUid));
    if (!hostRows.length) {
      throw new Error('Authenticated host profile not found.');
    }
    const host = sanitizeUserRow(hostRows[0]);
    const coupleCtx = await getCoupleContextForUser(host.uid);

    // Mandatory Backend Validation: 1v1, 2v2, and Party Games all require an active Couple Pairing
    if (!coupleCtx.activeCouple || coupleCtx.activeCouple.status !== 'active') {
      if (input.mode === '1v1') {
        throw new Error(
          'Couple pairing is mandatory for 1v1 multiplayer. Both partners must have registered individual accounts and an active Couple Pairing.'
        );
      }
      if (input.mode === 'party') {
        throw new Error(
          'Party Games require an active Couple Pairing. Each couple participates as a two-partner team (3 to 10 couples).'
        );
      }
      throw new Error(
        '2v2 Couple Mode requires an active Couple Pairing. Pair with your partner first in Profile & Couple.'
      );
    }

    const partnerProfile =
      coupleCtx.activeCouple.requesterUid === host.uid
        ? coupleCtx.activeCouple.partnerProfile
        : coupleCtx.activeCouple.requesterProfile;

    if (!partnerProfile) {
      throw new Error(
        'Both partners must have registered individual accounts in the database to create a multiplayer match.'
      );
    }

    let roomCode = generateRandomCode(6);
    for (let i = 0; i < 10; i++) {
      const existing = await db.select().from(rooms).where(eq(rooms.roomCode, roomCode));
      if (existing.length === 0) break;
      roomCode = generateRandomCode(6);
    }

    const visibility: 'public' | 'private' =
      input.visibility === 'private' ? 'private' : 'public';
    const joinPolicy: 'immediate' | 'approval_required' =
      visibility === 'public' && input.joinPolicy === 'approval_required'
        ? 'approval_required'
        : 'immediate';

    const maxPlayers = input.mode === 'party' ? 20 : input.mode === '2v2' ? 4 : 2;
    const players: RoomParticipantPayload[] = [
      {
        uid: host.uid,
        username: host.username,
        avatar: host.avatar,
        equippedSkin: host.equippedSkin,
        equippedBanner: host.equippedBanner,
        customPhotoUrl: host.customPhotoUrl,
        coupleId: coupleCtx.activeCouple.id,
        coupleName: coupleCtx.activeCouple.coupleName,
        teamSlot: 1,
        ready: true,
        online: true,
      },
    ];

    const teams: RoomCoupleTeamPayload[] = [];

    if (input.mode === '1v1') {
      if (input.includePairedPartner === true) {
        players.push({
          uid: partnerProfile.uid,
          username: partnerProfile.username,
          avatar: partnerProfile.avatar,
          equippedSkin: partnerProfile.equippedSkin,
          equippedBanner: partnerProfile.equippedBanner,
          customPhotoUrl: partnerProfile.customPhotoUrl,
          coupleId: coupleCtx.activeCouple.id,
          coupleName: coupleCtx.activeCouple.coupleName,
          teamSlot: 2,
          ready: true,
          online: Boolean(partnerProfile.isOnline),
        });
      }
    } else if (input.mode === '2v2') {
      if (input.includePairedPartner !== false) {
        players.push({
          uid: partnerProfile.uid,
          username: partnerProfile.username,
          avatar: partnerProfile.avatar,
          equippedSkin: partnerProfile.equippedSkin,
          equippedBanner: partnerProfile.equippedBanner,
          customPhotoUrl: partnerProfile.customPhotoUrl,
          coupleId: coupleCtx.activeCouple.id,
          coupleName: coupleCtx.activeCouple.coupleName,
          teamSlot: 1,
          ready: true,
          online: Boolean(partnerProfile.isOnline),
        });
      }

      teams.push({
        teamSlot: 1,
        coupleId: coupleCtx.activeCouple.id,
        coupleName:
          coupleCtx.activeCouple.coupleName ||
          `${host.username} & ${partnerProfile.username}`,
        coupleBanner: coupleCtx.activeCouple.coupleBanner,
        equippedCoupleSkin: coupleCtx.activeCouple.equippedCoupleSkin,
        coupleTrophies: coupleCtx.activeCouple.coupleTrophies || 0,
        score: 0,
        bothJoined: players.length >= 2,
        bothReady: players.length >= 2,
        members: players.map((p) => ({
          uid: p.uid,
          username: p.username,
          avatar: p.avatar,
          equippedSkin: p.equippedSkin,
          equippedBanner: p.equippedBanner,
          customPhotoUrl: p.customPhotoUrl,
          joined: true,
          ready: p.ready,
          online: p.online,
        })),
      });
    } else if (input.mode === 'party') {
      // Party Games: Auto-invite partner on join; couple counts once both join and ready up.
      const partnerJoinedImmediately = Boolean(input.includePairedPartner === true);
      if (partnerJoinedImmediately) {
        players.push({
          uid: partnerProfile.uid,
          username: partnerProfile.username,
          avatar: partnerProfile.avatar,
          equippedSkin: partnerProfile.equippedSkin,
          equippedBanner: partnerProfile.equippedBanner,
          customPhotoUrl: partnerProfile.customPhotoUrl,
          coupleId: coupleCtx.activeCouple.id,
          coupleName: coupleCtx.activeCouple.coupleName,
          teamSlot: 1,
          ready: true,
          online: Boolean(partnerProfile.isOnline),
        });
      } else {
        // Send automatic party room invitation to the paired partner
        await db.insert(gameInvitations).values({
          inviteType: 'party',
          senderUid: host.uid,
          senderUsername: host.username,
          senderAvatar: host.avatar,
          senderCoupleId: coupleCtx.activeCouple.id,
          senderCoupleName: coupleCtx.activeCouple.coupleName,
          targetUid: partnerProfile.uid,
          targetUsername: partnerProfile.username,
          targetCoupleId: coupleCtx.activeCouple.id,
          targetCoupleName: coupleCtx.activeCouple.coupleName,
          gameId: input.gameId,
          roomCode,
          status: 'pending',
        });
      }

      teams.push({
        teamSlot: 1,
        coupleId: coupleCtx.activeCouple.id,
        coupleName:
          coupleCtx.activeCouple.coupleName ||
          `${host.username} & ${partnerProfile.username}`,
        coupleBanner: coupleCtx.activeCouple.coupleBanner,
        equippedCoupleSkin: coupleCtx.activeCouple.equippedCoupleSkin,
        coupleTrophies: coupleCtx.activeCouple.coupleTrophies || 0,
        score: 0,
        bothJoined: partnerJoinedImmediately,
        bothReady: partnerJoinedImmediately,
        members: [
          {
            uid: host.uid,
            username: host.username,
            avatar: host.avatar,
            equippedSkin: host.equippedSkin,
            equippedBanner: host.equippedBanner,
            customPhotoUrl: host.customPhotoUrl,
            joined: true,
            ready: true,
            online: true,
            individualScore: 0,
          },
          {
            uid: partnerProfile.uid,
            username: partnerProfile.username,
            avatar: partnerProfile.avatar,
            equippedSkin: partnerProfile.equippedSkin,
            equippedBanner: partnerProfile.equippedBanner,
            customPhotoUrl: partnerProfile.customPhotoUrl,
            joined: partnerJoinedImmediately,
            ready: partnerJoinedImmediately,
            online: Boolean(partnerProfile.isOnline),
            individualScore: 0,
          },
        ],
      });
    }

    const invitedUids = Array.from(
      new Set([
        host.uid,
        partnerProfile.uid,
        ...(Array.isArray(input.invitedUids) ? input.invitedUids : []),
      ])
    );

    const sessionSeed = generateFreshGameSeed();
    const partyDef = PARTY_GAMES.find((g) => g.id === input.gameId);
    const mergedSettings = {
      ...(input.settings || {}),
      visibility,
      joinPolicy,
      minCouples: input.mode === 'party' ? 3 : input.mode === '2v2' ? 2 : 1,
      maxCouples: input.mode === 'party' ? 10 : input.mode === '2v2' ? 2 : 1,
      partyRounds: partyDef?.partyRounds || 4,
    };

    const systemChat = [
      {
        id: `sys-${Date.now()}`,
        sender: host.username,
        text:
          input.mode === 'party'
            ? `Created ${visibility.toUpperCase()} PARTY ROOM #${roomCode} (3–10 Couples · 6–20 Players). Paired partner @${partnerProfile.username} has been invited!`
            : `Created ${visibility.toUpperCase()} ${input.mode.toUpperCase()} room #${roomCode} (${maxPlayers} player slots · ${
                joinPolicy === 'approval_required' ? 'Host Approval Required' : 'Immediate Join'
              }).`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ];

    const inserted = await db
      .insert(rooms)
      .values({
        roomCode,
        gameId: input.gameId,
        mode: input.mode,
        visibility,
        joinPolicy,
        maxPlayers,
        hostUid: host.uid,
        hostName: host.username,
        hostAvatar: host.avatar,
        status: 'lobby',
        settingsJson: JSON.stringify(mergedSettings),
        playersJson: JSON.stringify(players),
        teamsJson: JSON.stringify(teams),
        pendingRequestsJson: JSON.stringify([]),
        invitedUidsJson: JSON.stringify(invitedUids),
        gameStateJson: JSON.stringify({ sessionSeed, roundNumber: 1 }),
        chatJson: JSON.stringify(systemChat),
        voiceParticipantsJson: JSON.stringify([]),
      })
      .returning();

    return inserted[0];
  } catch (error) {
    console.error('Database createValidatedMultiplayerRoom failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to create multiplayer room.';
    throw new Error(msg, { cause: error });
  }
}

export async function inspectRoomForJoin(roomCode: string, actorUid?: string) {
  try {
    const cleanCode = roomCode.trim().toUpperCase();
    if (!cleanCode) {
      return {
        valid: false,
        reason: 'invalid_code',
        message: 'Please enter a valid room number.',
        room: null,
      };
    }

    const rows = await db.select().from(rooms).where(eq(rooms.roomCode, cleanCode));
    if (!rows.length) {
      return {
        valid: false,
        reason: 'not_found',
        message: `Room #${cleanCode} does not exist. Check the room number and try again.`,
        room: null,
      };
    }

    const room = rows[0];
    const players: RoomParticipantPayload[] = JSON.parse(room.playersJson || '[]');
    const teams: RoomCoupleTeamPayload[] = JSON.parse(room.teamsJson || '[]');
    const pendingRequests: RoomJoinRequestPayload[] = JSON.parse(
      room.pendingRequestsJson || '[]'
    );
    const invitedUids: string[] = JSON.parse(room.invitedUidsJson || '[]');
    const settings: Record<string, unknown> = JSON.parse(room.settingsJson || '{}');
    const visibility: 'public' | 'private' =
      room.visibility === 'private' || settings.visibility === 'private'
        ? 'private'
        : 'public';
    const joinPolicy: 'immediate' | 'approval_required' =
      room.joinPolicy === 'approval_required' || settings.joinPolicy === 'approval_required'
        ? 'approval_required'
        : 'immediate';

    const isAlreadyParticipant = actorUid
      ? players.some((p) => p.uid === actorUid) ||
        teams.some((t) => t.members.some((m) => m.uid === actorUid && m.joined))
      : false;

    const hydratedRoom = {
      ...room,
      visibility,
      joinPolicy,
      players,
      teams,
      pendingRequests,
      invitedUids,
    };

    if (room.status === 'finished' || room.status === 'expired') {
      return {
        valid: false,
        reason: 'expired',
        message: `Room #${cleanCode} has already finished or expired.`,
        room: hydratedRoom,
      };
    }

    if (room.status === 'playing' && !isAlreadyParticipant) {
      return {
        valid: false,
        reason: 'in_progress',
        message: `Room #${cleanCode} is already in an active match and closed to new players.`,
        room: hydratedRoom,
      };
    }

    if (room.mode === 'party') {
      // Check if actor belongs to an existing couple slot in the party or if 10 couples are already seated
      const actorInExistingTeam = actorUid
        ? teams.some((t) => t.members.some((m) => m.uid === actorUid))
        : false;
      if (!isAlreadyParticipant && !actorInExistingTeam && teams.length >= 10) {
        return {
          valid: false,
          reason: 'full',
          message: `Party Room #${cleanCode} has reached the maximum capacity of 10 couples (20 players).`,
          room: hydratedRoom,
        };
      }
    } else if (!isAlreadyParticipant && players.length >= room.maxPlayers) {
      return {
        valid: false,
        reason: 'full',
        message: `Room #${cleanCode} is full (${players.length}/${room.maxPlayers} players).`,
        room: hydratedRoom,
      };
    }

    // Check if private 1v1 room is restricted to the paired partner
    if (
      visibility === 'private' &&
      !isAlreadyParticipant &&
      actorUid &&
      (settings.inviteMode === 'username_1v1' || settings.inviteMode === 'partner_1v1') &&
      typeof settings.invitedUid === 'string' &&
      settings.invitedUid !== actorUid &&
      room.hostUid !== actorUid
    ) {
      return {
        valid: false,
        reason: 'unauthorized_private',
        message: `Room #${cleanCode} is a private 1v1 partner duel reserved for @${String(
          settings.invitedUsername || 'invited partner'
        )}.`,
        room: null,
      };
    }

    return {
      valid: true,
      reason: 'ok',
      message: isAlreadyParticipant
        ? `You are already a member of Room #${cleanCode}.`
        : room.mode === 'party'
        ? `Party Room #${cleanCode} is open (${teams.length}/10 Couples · ${players.length}/20 Players).`
        : joinPolicy === 'approval_required' && visibility === 'public'
        ? `Room #${cleanCode} is open (${players.length}/${room.maxPlayers} players · Host Approval Required).`
        : `Room #${cleanCode} is open (${players.length}/${room.maxPlayers} players).`,
      room: hydratedRoom,
    };
  } catch (error) {
    console.error('Database inspectRoomForJoin failed:', error);
    throw new Error('Failed to validate room number.', { cause: error });
  }
}

export async function joinValidatedMultiplayerRoom(input: {
  actorUid: string;
  roomCode: string;
  includePairedPartner?: boolean;
  viaDirectCodeOrInvite?: boolean;
}) {
  try {
    const inspection = await inspectRoomForJoin(input.roomCode, input.actorUid);
    if (!inspection.valid || !inspection.room) {
      throw new Error(inspection.message);
    }

    const userRows = await db.select().from(users).where(eq(users.uid, input.actorUid));
    if (!userRows.length) {
      throw new Error('Authenticated user profile not found.');
    }
    const actor = sanitizeUserRow(userRows[0]);
    const coupleCtx = await getCoupleContextForUser(actor.uid);

    // Mandatory Backend Validation: 1v1, 2v2, and Party Games all require an active Couple Pairing
    if (!coupleCtx.activeCouple || coupleCtx.activeCouple.status !== 'active') {
      throw new Error(
        `Couple pairing is mandatory for ${inspection.room.mode.toUpperCase()} multiplayer. Please pair with your partner in Profile & Couple first.`
      );
    }

    const room = inspection.room;
    const players: RoomParticipantPayload[] = [...room.players];
    const teams: RoomCoupleTeamPayload[] = [...room.teams];
    const pendingRequests: RoomJoinRequestPayload[] = [
      ...(room.pendingRequests || []),
    ];
    const invitedUids: string[] = [...(room.invitedUids || [])];
    const chat = JSON.parse(room.chatJson || '[]');

    // Enforce Partner-Only 1v1 eligibility on the backend when joining a 1v1 room
    if (room.mode === '1v1' && room.hostUid !== actor.uid) {
      const hostCoupleId = coupleCtx.activeCouple.id;
      const isHostPairedPartner =
        coupleCtx.activeCouple.requesterUid === room.hostUid ||
        coupleCtx.activeCouple.partnerUid === room.hostUid;
      if (!isHostPairedPartner || !hostCoupleId) {
        throw new Error(
          '1v1 matches are restricted exclusively to actively paired partners. You cannot join a 1v1 match hosted by another couple.'
        );
      }
    }

    const isAlreadyInRoom = players.some((p) => p.uid === actor.uid);
    const isHost = room.hostUid === actor.uid;
    const isPreApproved = invitedUids.includes(actor.uid);

    if (
      room.visibility === 'private' &&
      !isAlreadyInRoom &&
      !isHost &&
      !isPreApproved &&
      input.viaDirectCodeOrInvite === false
    ) {
      throw new Error(
        `Room #${room.roomCode} is private. You must have a valid room code or direct invitation from the host to join.`
      );
    }

    if (
      room.visibility === 'public' &&
      room.joinPolicy === 'approval_required' &&
      !isAlreadyInRoom &&
      !isHost &&
      !isPreApproved
    ) {
      const existingReqIdx = pendingRequests.findIndex((r) => r.uid === actor.uid);
      if (existingReqIdx >= 0 && pendingRequests[existingReqIdx].status === 'pending') {
        return {
          ...room,
          pendingApproval: true,
          pendingMessage: `Your request to join Room #${room.roomCode} is awaiting approval from host @${room.hostName}.`,
        };
      }

      const newReq: RoomJoinRequestPayload = {
        uid: actor.uid,
        username: actor.username,
        avatar: actor.avatar,
        coupleId: coupleCtx.activeCouple.id,
        coupleName: coupleCtx.activeCouple.coupleName,
        requestedAt: new Date().toISOString(),
        status: 'pending',
      };

      const nextPending =
        existingReqIdx >= 0
          ? pendingRequests.map((r, i) => (i === existingReqIdx ? newReq : r))
          : [...pendingRequests, newReq];

      chat.push({
        id: `req-${Date.now()}`,
        sender: actor.username,
        text: `@${actor.username} requested to join the room (awaiting host approval).`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      });

      const updatedPendingRows = await db
        .update(rooms)
        .set({
          pendingRequestsJson: JSON.stringify(nextPending),
          chatJson: JSON.stringify(chat),
          updatedAt: new Date(),
        })
        .where(eq(rooms.roomCode, room.roomCode))
        .returning();

      return {
        ...updatedPendingRows[0],
        pendingApproval: true,
        pendingMessage: `Join request sent! Waiting for host @${room.hostName} to approve your entry into Room #${room.roomCode}.`,
      };
    }

    const partnerProfile =
      coupleCtx.activeCouple.requesterUid === actor.uid
        ? coupleCtx.activeCouple.partnerProfile
        : coupleCtx.activeCouple.requesterProfile;

    if (room.mode === 'party') {
      const coupleId = coupleCtx.activeCouple.id;
      let teamIdx = teams.findIndex((t) => t.coupleId === coupleId);

      if (teamIdx < 0) {
        if (teams.length >= 10) {
          throw new Error(
            `Party Room #${room.roomCode} already has the maximum of 10 couples (20 players).`
          );
        }
        const assignedSlot = teams.length + 1;
        const includeBothImmediately = Boolean(input.includePairedPartner === true && partnerProfile);

        const newTeam: RoomCoupleTeamPayload = {
          teamSlot: assignedSlot,
          coupleId,
          coupleName:
            coupleCtx.activeCouple.coupleName ||
            `${actor.username} & ${partnerProfile?.username || 'Partner'}`,
          coupleBanner: coupleCtx.activeCouple.coupleBanner,
          equippedCoupleSkin: coupleCtx.activeCouple.equippedCoupleSkin,
          coupleTrophies: coupleCtx.activeCouple.coupleTrophies || 0,
          score: 0,
          bothJoined: includeBothImmediately,
          bothReady: includeBothImmediately,
          members: [
            {
              uid: actor.uid,
              username: actor.username,
              avatar: actor.avatar,
              equippedSkin: actor.equippedSkin,
              equippedBanner: actor.equippedBanner,
              customPhotoUrl: actor.customPhotoUrl,
              joined: true,
              ready: true,
              online: true,
              individualScore: 0,
            },
            ...(partnerProfile
              ? [
                  {
                    uid: partnerProfile.uid,
                    username: partnerProfile.username,
                    avatar: partnerProfile.avatar,
                    equippedSkin: partnerProfile.equippedSkin,
                    equippedBanner: partnerProfile.equippedBanner,
                    customPhotoUrl: partnerProfile.customPhotoUrl,
                    joined: includeBothImmediately,
                    ready: includeBothImmediately,
                    online: Boolean(partnerProfile.isOnline),
                    individualScore: 0,
                  },
                ]
              : []),
          ],
        };
        teams.push(newTeam);
        teamIdx = teams.length - 1;

        if (!players.some((p) => p.uid === actor.uid)) {
          players.push({
            uid: actor.uid,
            username: actor.username,
            avatar: actor.avatar,
            equippedSkin: actor.equippedSkin,
            equippedBanner: actor.equippedBanner,
            customPhotoUrl: actor.customPhotoUrl,
            coupleId,
            coupleName: coupleCtx.activeCouple.coupleName,
            teamSlot: assignedSlot,
            ready: true,
            online: true,
          });
        }

        if (includeBothImmediately && partnerProfile && !players.some((p) => p.uid === partnerProfile.uid)) {
          players.push({
            uid: partnerProfile.uid,
            username: partnerProfile.username,
            avatar: partnerProfile.avatar,
            equippedSkin: partnerProfile.equippedSkin,
            equippedBanner: partnerProfile.equippedBanner,
            customPhotoUrl: partnerProfile.customPhotoUrl,
            coupleId,
            coupleName: coupleCtx.activeCouple.coupleName,
            teamSlot: assignedSlot,
            ready: true,
            online: Boolean(partnerProfile.isOnline),
          });
        } else if (partnerProfile) {
          if (!invitedUids.includes(partnerProfile.uid)) {
            invitedUids.push(partnerProfile.uid);
          }
          // Auto-invite paired partner to join their couple slot in the Party Room
          await db.insert(gameInvitations).values({
            inviteType: 'party',
            senderUid: actor.uid,
            senderUsername: actor.username,
            senderAvatar: actor.avatar,
            senderCoupleId: coupleId,
            senderCoupleName: coupleCtx.activeCouple.coupleName,
            targetUid: partnerProfile.uid,
            targetUsername: partnerProfile.username,
            targetCoupleId: coupleId,
            targetCoupleName: coupleCtx.activeCouple.coupleName,
            gameId: room.gameId,
            roomCode: room.roomCode,
            status: 'pending',
          });
        }

        chat.push({
          id: `join-party-${Date.now()}`,
          sender: actor.username,
          text: includeBothImmediately
            ? `Couple "${newTeam.coupleName}" joined Party Slot #${assignedSlot} (${teams.length}/10 Couples)!`
            : `@${actor.username} reserved Party Slot #${assignedSlot} for "${newTeam.coupleName}" and auto-invited partner @${partnerProfile?.username || 'partner'}!`,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        });
      } else {
        // Couple already has a slot in this Party Room — mark actor (and optionally partner) as joined & ready
        const existingTeam = teams[teamIdx];
        const updatedMembers = existingTeam.members.map((m) => {
          if (m.uid === actor.uid || (input.includePairedPartner === true && partnerProfile && m.uid === partnerProfile.uid)) {
            return { ...m, joined: true, ready: true, online: true };
          }
          return m;
        });
        const bothJoined = updatedMembers.length >= 2 && updatedMembers.every((m) => m.joined);
        const bothReady = updatedMembers.length >= 2 && updatedMembers.every((m) => m.joined && m.ready);

        teams[teamIdx] = {
          ...existingTeam,
          members: updatedMembers,
          bothJoined,
          bothReady,
        };

        if (!players.some((p) => p.uid === actor.uid)) {
          players.push({
            uid: actor.uid,
            username: actor.username,
            avatar: actor.avatar,
            equippedSkin: actor.equippedSkin,
            equippedBanner: actor.equippedBanner,
            customPhotoUrl: actor.customPhotoUrl,
            coupleId,
            coupleName: coupleCtx.activeCouple.coupleName,
            teamSlot: existingTeam.teamSlot,
            ready: true,
            online: true,
          });
          chat.push({
            id: `join-partner-${Date.now()}`,
            sender: actor.username,
            text: `@${actor.username} joined their partner in Couple Slot #${existingTeam.teamSlot} (${existingTeam.coupleName} is now complete & ready)!`,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          });
        } else {
          const pIdx = players.findIndex((p) => p.uid === actor.uid);
          if (pIdx >= 0) {
            players[pIdx] = { ...players[pIdx], ready: true, online: true };
          }
        }

        if (input.includePairedPartner === true && partnerProfile && !players.some((p) => p.uid === partnerProfile.uid)) {
          players.push({
            uid: partnerProfile.uid,
            username: partnerProfile.username,
            avatar: partnerProfile.avatar,
            equippedSkin: partnerProfile.equippedSkin,
            equippedBanner: partnerProfile.equippedBanner,
            customPhotoUrl: partnerProfile.customPhotoUrl,
            coupleId,
            coupleName: coupleCtx.activeCouple.coupleName,
            teamSlot: existingTeam.teamSlot,
            ready: true,
            online: Boolean(partnerProfile.isOnline),
          });
        }
      }
    } else {
      const existingIdx = players.findIndex((p) => p.uid === actor.uid);
      if (existingIdx >= 0) {
        players[existingIdx] = { ...players[existingIdx], online: true };
      } else {
        if (room.mode === '2v2') {
          const assignedTeamSlot: 1 | 2 = teams.some((t) => t.coupleId === coupleCtx.activeCouple!.id)
            ? ((teams.find((t) => t.coupleId === coupleCtx.activeCouple!.id)?.teamSlot as 1 | 2) || 1)
            : teams.length === 0
            ? 1
            : 2;

          players.push({
            uid: actor.uid,
            username: actor.username,
            avatar: actor.avatar,
            equippedSkin: actor.equippedSkin,
            equippedBanner: actor.equippedBanner,
            customPhotoUrl: actor.customPhotoUrl,
            coupleId: coupleCtx.activeCouple.id,
            coupleName: coupleCtx.activeCouple.coupleName,
            teamSlot: assignedTeamSlot,
            ready: true,
            online: true,
          });

          if (
            input.includePairedPartner !== false &&
            partnerProfile &&
            players.length < room.maxPlayers &&
            !players.some((p) => p.uid === partnerProfile.uid)
          ) {
            players.push({
              uid: partnerProfile.uid,
              username: partnerProfile.username,
              avatar: partnerProfile.avatar,
              equippedSkin: partnerProfile.equippedSkin,
              equippedBanner: partnerProfile.equippedBanner,
              customPhotoUrl: partnerProfile.customPhotoUrl,
              coupleId: coupleCtx.activeCouple.id,
              coupleName: coupleCtx.activeCouple.coupleName,
              teamSlot: assignedTeamSlot,
              ready: true,
              online: true,
            });
          }

          const teamIdx = teams.findIndex((t) => t.coupleId === coupleCtx.activeCouple!.id);
          const coupleMembers = players
            .filter((p) => p.coupleId === coupleCtx.activeCouple!.id)
            .map((p) => ({
              uid: p.uid,
              username: p.username,
              avatar: p.avatar,
              equippedSkin: p.equippedSkin,
              equippedBanner: p.equippedBanner,
              customPhotoUrl: p.customPhotoUrl,
              joined: true,
              ready: p.ready,
              online: p.online,
            }));

          if (teamIdx >= 0) {
            teams[teamIdx].members = coupleMembers;
            teams[teamIdx].bothJoined = coupleMembers.length >= 2;
            teams[teamIdx].bothReady = coupleMembers.length >= 2;
          } else {
            teams.push({
              teamSlot: assignedTeamSlot,
              coupleId: coupleCtx.activeCouple.id,
              coupleName:
                coupleCtx.activeCouple.coupleName ||
                `${actor.username} & ${partnerProfile?.username || 'Partner'}`,
              coupleBanner: coupleCtx.activeCouple.coupleBanner,
              equippedCoupleSkin: coupleCtx.activeCouple.equippedCoupleSkin,
              coupleTrophies: coupleCtx.activeCouple.coupleTrophies || 0,
              score: 0,
              bothJoined: coupleMembers.length >= 2,
              bothReady: coupleMembers.length >= 2,
              members: coupleMembers,
            });
          }
        } else {
          if (players.length >= room.maxPlayers) {
            throw new Error(`Room #${room.roomCode} is already full.`);
          }
          players.push({
            uid: actor.uid,
            username: actor.username,
            avatar: actor.avatar,
            equippedSkin: actor.equippedSkin,
            equippedBanner: actor.equippedBanner,
            customPhotoUrl: actor.customPhotoUrl,
            coupleId: coupleCtx.activeCouple?.id || 0,
            coupleName: coupleCtx.activeCouple?.coupleName || '',
            teamSlot: 2,
            ready: true,
            online: true,
          });
        }

        chat.push({
          id: `join-${Date.now()}`,
          sender: actor.username,
          text:
            room.mode === '2v2' && coupleCtx.activeCouple
              ? `${coupleCtx.activeCouple.coupleName} joined the 2v2 Couple lobby!`
              : `${actor.username} joined the room!`,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        });
      }
    }

    const cleanedPending = pendingRequests.filter((r) => r.uid !== actor.uid);

    const readyToAutoStart =
      (room.mode === '1v1' && players.length >= 2) ||
      (room.mode === '2v2' &&
        players.length >= 4 &&
        teams.length >= 2 &&
        teams[0]?.coupleId !== teams[1]?.coupleId);

    const nextStatus =
      readyToAutoStart && room.status === 'lobby' ? 'playing' : room.status;

    let nextGameStateJson = room.gameStateJson;
    if (readyToAutoStart && room.status === 'lobby') {
      const existingState = (() => {
        try {
          return JSON.parse(room.gameStateJson || '{}');
        } catch {
          return {};
        }
      })();
      const roomSettings = (() => {
        try {
          return JSON.parse(room.settingsJson || '{}');
        } catch {
          return {};
        }
      })();
      const initialized = buildInitialMatchGameState({
        gameId: room.gameId,
        mode: room.mode === '2v2' ? '2v2' : '1v1',
        hostUid: room.hostUid,
        players,
        teams,
        settings: roomSettings,
        existingState,
      });
      nextGameStateJson = JSON.stringify(initialized);
    }

    const updated = await db
      .update(rooms)
      .set({
        status: nextStatus,
        playersJson: JSON.stringify(players),
        teamsJson: JSON.stringify(teams),
        pendingRequestsJson: JSON.stringify(cleanedPending),
        invitedUidsJson: JSON.stringify(invitedUids),
        gameStateJson: nextGameStateJson,
        chatJson: JSON.stringify(chat),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, room.roomCode))
      .returning();

    return (await getRoomByCode(room.roomCode)) || updated[0];
  } catch (error) {
    console.error('Database joinValidatedMultiplayerRoom failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to join room.';
    throw new Error(msg, { cause: error });
  }
}

export async function respondToRoomJoinRequest(input: {
  hostUid: string;
  roomCode: string;
  requesterUid: string;
  approve: boolean;
}) {
  const cleanCode = input.roomCode.trim().toUpperCase();
  const rows = await db.select().from(rooms).where(eq(rooms.roomCode, cleanCode));
  if (!rows.length) {
    throw new Error(`Room #${cleanCode} not found.`);
  }
  const room = rows[0];
  if (room.hostUid !== input.hostUid) {
    throw new Error('Only the room host can approve or decline join requests.');
  }

  const pendingRequests: RoomJoinRequestPayload[] = JSON.parse(
    room.pendingRequestsJson || '[]'
  );
  const invitedUids: string[] = JSON.parse(room.invitedUidsJson || '[]');
  const chat = JSON.parse(room.chatJson || '[]');

  const targetReq = pendingRequests.find((r) => r.uid === input.requesterUid);
  if (!targetReq) {
    throw new Error('Join request not found or already handled.');
  }

  const remainingRequests = pendingRequests.filter((r) => r.uid !== input.requesterUid);

  if (!input.approve) {
    chat.push({
      id: `decl-${Date.now()}`,
      sender: room.hostName,
      text: `Declined join request from @${targetReq.username}.`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    });
    const updated = await db
      .update(rooms)
      .set({
        pendingRequestsJson: JSON.stringify(remainingRequests),
        chatJson: JSON.stringify(chat),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, cleanCode))
      .returning();
    return updated[0];
  }

  const nextInvited = Array.from(new Set([...invitedUids, input.requesterUid]));
  await db
    .update(rooms)
    .set({
      pendingRequestsJson: JSON.stringify(remainingRequests),
      invitedUidsJson: JSON.stringify(nextInvited),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, cleanCode));

  return await joinValidatedMultiplayerRoom({
    actorUid: input.requesterUid,
    roomCode: cleanCode,
    includePairedPartner: room.mode === '2v2',
    viaDirectCodeOrInvite: true,
  });
}

export async function listJoinablePublicRooms(input?: {
  gameId?: string;
  mode?: 'all' | '1v1' | '2v2' | 'party';
  actorUid?: string;
}) {
  try {
    const allRooms = await db
      .select()
      .from(rooms)
      .orderBy(desc(rooms.updatedAt))
      .limit(60);

    const allUsers = await db.select().from(users);
    const userByUid = new Map(allUsers.map((u) => [u.uid, u]));
    const nowMs = Date.now();
    const twoHoursMs = 2 * 60 * 60 * 1000;

    const publicRooms = [];

    for (const r of allRooms) {
      if (r.status !== 'lobby') continue;
      // 1v1 does not support public room browsing (strictly partner-vs-partner challenge)
      if (r.mode === '1v1') continue;

      const updatedMs = r.updatedAt ? new Date(r.updatedAt).getTime() : nowMs;
      if (nowMs - updatedMs > twoHoursMs) continue;

      let settings: Record<string, unknown> = {};
      let players: RoomParticipantPayload[] = [];
      let teams: RoomCoupleTeamPayload[] = [];
      let pendingRequests: RoomJoinRequestPayload[] = [];

      try {
        settings = JSON.parse(r.settingsJson || '{}');
      } catch {
        settings = {};
      }
      try {
        players = JSON.parse(r.playersJson || '[]');
      } catch {
        players = [];
      }
      try {
        teams = JSON.parse(r.teamsJson || '[]');
      } catch {
        teams = [];
      }
      try {
        pendingRequests = JSON.parse(r.pendingRequestsJson || '[]');
      } catch {
        pendingRequests = [];
      }

      const visibility =
        r.visibility === 'private' || settings.visibility === 'private'
          ? 'private'
          : 'public';
      if (visibility !== 'public') continue;

      const maxPlayers = r.maxPlayers || (r.mode === 'party' ? 20 : r.mode === '2v2' ? 4 : 2);
      const isParticipant = input?.actorUid
        ? players.some((p) => p.uid === input.actorUid) ||
          teams.some((t) => t.members.some((m) => m.uid === input.actorUid && m.joined))
        : false;
      if (r.mode === 'party') {
        if (teams.length >= 10 && !isParticipant) continue;
      } else if (players.length >= maxPlayers && !isParticipant) {
        continue;
      }

      if (input?.gameId && input.gameId !== 'all' && r.gameId !== input.gameId) {
        continue;
      }
      if (input?.mode && input.mode !== 'all' && r.mode !== input.mode) {
        continue;
      }

      const hostUser = userByUid.get(r.hostUid);
      const gameDef = ALL_ARCADE_GAMES.find((g) => g.id === r.gameId);
      const joinPolicy: 'immediate' | 'approval_required' =
        r.joinPolicy === 'approval_required' || settings.joinPolicy === 'approval_required'
          ? 'approval_required'
          : 'immediate';

      const myPendingRequest = input?.actorUid
        ? pendingRequests.some(
            (req) => req.uid === input.actorUid && req.status === 'pending'
          )
        : false;

      publicRooms.push({
        roomCode: r.roomCode,
        gameId: r.gameId,
        gameTitle: gameDef?.title || r.gameId,
        mode: (r.mode === 'party' ? 'party' : r.mode === '2v2' ? '2v2' : '1v1') as
          | '1v1'
          | '2v2'
          | 'party',
        visibility: 'public' as const,
        joinPolicy,
        hostUid: r.hostUid,
        hostName: hostUser?.username || r.hostName,
        hostAvatar: hostUser?.avatar || r.hostAvatar || 'kitsune',
        currentPlayers: players.length,
        maxPlayers,
        currentCouples: teams.length,
        maxCouples: r.mode === 'party' ? 10 : 2,
        status: r.status,
        players,
        teams,
        pendingRequestsCount: pendingRequests.length,
        myPendingRequest,
        isParticipant,
        updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : new Date().toISOString(),
      });
    }

    return publicRooms;
  } catch (error) {
    console.error('Database listJoinablePublicRooms failed:', error);
    return [];
  }
}

export async function upsertMultiplayerRoom(input: {
  roomCode: string;
  gameId: string;
  mode?: '1v1' | '2v2' | 'party';
  visibility?: 'public' | 'private';
  joinPolicy?: 'immediate' | 'approval_required';
  maxPlayers?: number;
  hostUid: string;
  hostName: string;
  hostAvatar?: string;
  status: string;
  settings?: Record<string, unknown>;
  players: unknown[];
  teams?: unknown[];
  pendingRequests?: unknown[];
  invitedUids?: string[];
  gameState: Record<string, unknown>;
  chat: unknown[];
  voiceParticipants: unknown[];
}) {
  try {
    const cleanCode = input.roomCode.trim().toUpperCase();
    const existingRows = await db
      .select()
      .from(rooms)
      .where(eq(rooms.roomCode, cleanCode));
    const existingRoom = existingRows[0] || null;

    const effectiveMode =
      input.mode || (existingRoom?.mode as '1v1' | '2v2' | 'party') || '1v1';

    // Filter out any legacy simulated/bot entries if ever passed
    const cleanPlayers = (Array.isArray(input.players) ? input.players : []).filter(
      (p: unknown) => {
        const uid = String((p as { uid?: string })?.uid || '');
        return Boolean(uid && !uid.startsWith('party_bot_') && !uid.startsWith('bot_'));
      }
    );

    const cleanTeams = (Array.isArray(input.teams) ? input.teams : []).filter(
      (t: unknown) => {
        const team = t as RoomCoupleTeamPayload;
        if (team?.isDemoCouple) return false;
        if (!Array.isArray(team?.members)) return false;
        return team.members.every(
          (m) => m.uid && !m.uid.startsWith('party_bot_') && !m.uid.startsWith('bot_')
        );
      }
    ) as RoomCoupleTeamPayload[];

    // If transitioning a Party Room to 'playing', enforce that at least 3 real couples (6 human players) are joined and ready
    if (
      effectiveMode === 'party' &&
      input.status === 'playing' &&
      existingRoom?.status === 'lobby'
    ) {
      const readyCouples = cleanTeams.filter(
        (t) =>
          !t.isDemoCouple &&
          (t.bothReady ||
            (Array.isArray(t.members) &&
              t.members.length >= 2 &&
              t.members.every(
                (m) =>
                  m.uid &&
                  !m.uid.startsWith('party_bot_') &&
                  m.joined !== false &&
                  m.ready !== false
              )))
      );
      if (readyCouples.length < 3) {
        throw new Error(
          `Party Games require at least 3 real paired couples (6 human players) ready to start. Currently ${readyCouples.length}/3 minimum real couples are ready.`
        );
      }
      if (cleanTeams.length > 10) {
        throw new Error('Party Games support a maximum of 10 couples (20 players).');
      }
    }

    let existingGameState: Record<string, unknown> = {};
    if (existingRoom?.gameStateJson) {
      try {
        existingGameState = JSON.parse(existingRoom.gameStateJson || '{}');
      } catch {
        existingGameState = {};
      }
    }

    const existingVersion = Number(existingGameState.stateVersion || 0);
    const incomingVersion = Number(input.gameState?.stateVersion || 0);
    const isReset = Boolean(input.gameState?.forceReset);

    // Prevent stale client polls from overwriting a newer authoritative gameState
    let mergedGameState: Record<string, unknown>;
    if (!isReset && existingVersion > 0 && incomingVersion > 0 && incomingVersion < existingVersion) {
      mergedGameState = {
        ...input.gameState,
        ...existingGameState,
        stateVersion: existingVersion,
      };
    } else {
      const nextVersion = Math.max(existingVersion, incomingVersion) + 1;
      mergedGameState = {
        ...existingGameState,
        ...input.gameState,
        sessionSeed:
          typeof input.gameState?.sessionSeed === 'number' && input.gameState.sessionSeed > 0
            ? input.gameState.sessionSeed
            : typeof existingGameState.sessionSeed === 'number' && existingGameState.sessionSeed > 0
            ? existingGameState.sessionSeed
            : generateFreshGameSeed(),
        stateVersion: nextVersion,
      };
      delete mergedGameState.forceReset;
    }

    const visibility: 'public' | 'private' =
      input.visibility ||
      (existingRoom?.visibility as 'public' | 'private') ||
      (input.settings?.visibility === 'private' ? 'private' : 'public');

    const joinPolicy: 'immediate' | 'approval_required' =
      input.joinPolicy ||
      (existingRoom?.joinPolicy as 'immediate' | 'approval_required') ||
      (input.settings?.joinPolicy === 'approval_required'
        ? 'approval_required'
        : 'immediate');

    const mergedSettings = {
      ...(existingRoom?.settingsJson ? JSON.parse(existingRoom.settingsJson || '{}') : {}),
      ...(input.settings || {}),
      visibility,
      joinPolicy,
    };

    const pendingRequestsJson = input.pendingRequests
      ? JSON.stringify(input.pendingRequests)
      : existingRoom?.pendingRequestsJson || '[]';

    const invitedUidsJson = input.invitedUids
      ? JSON.stringify(input.invitedUids)
      : existingRoom?.invitedUidsJson || '[]';

    const resolvedMaxPlayers =
      input.maxPlayers ||
      (effectiveMode === 'party' ? 20 : effectiveMode === '2v2' ? 4 : 2);

    // Detect if the match has reached a completed/gameover state
    const isGameStateFinished =
      mergedGameState.matchStatus === 'gameover' ||
      mergedGameState.phase === 'finished' ||
      Boolean(mergedGameState.matchOutcome);

    // Never downgrade a room from 'playing' back to 'lobby' unless explicitly resetting
    const resolvedStatus = isGameStateFinished
      ? 'finished'
      : existingRoom?.status === 'playing' && input.status === 'lobby' && !isReset
      ? 'playing'
      : input.status;

    const rows = await db
      .insert(rooms)
      .values({
        roomCode: cleanCode,
        gameId: input.gameId,
        mode: effectiveMode,
        visibility,
        joinPolicy,
        maxPlayers: resolvedMaxPlayers,
        hostUid: input.hostUid,
        hostName: input.hostName,
        hostAvatar: input.hostAvatar || existingRoom?.hostAvatar || 'kitsune',
        status: resolvedStatus,
        settingsJson: JSON.stringify(mergedSettings),
        playersJson: JSON.stringify(cleanPlayers),
        teamsJson: JSON.stringify(cleanTeams),
        pendingRequestsJson,
        invitedUidsJson,
        gameStateJson: JSON.stringify(mergedGameState),
        chatJson: JSON.stringify(input.chat),
        voiceParticipantsJson: JSON.stringify(input.voiceParticipants),
      })
      .onConflictDoUpdate({
        target: rooms.roomCode,
        set: {
          gameId: input.gameId,
          mode: effectiveMode,
          visibility,
          joinPolicy,
          maxPlayers: resolvedMaxPlayers,
          status: resolvedStatus,
          settingsJson: JSON.stringify(mergedSettings),
          playersJson: JSON.stringify(cleanPlayers),
          teamsJson: JSON.stringify(cleanTeams),
          pendingRequestsJson,
          invitedUidsJson,
          gameStateJson: JSON.stringify(mergedGameState),
          chatJson: JSON.stringify(input.chat),
          voiceParticipantsJson: JSON.stringify(input.voiceParticipants),
          updatedAt: new Date(),
        },
      })
      .returning();

    if (resolvedStatus === 'finished') {
      await db
        .update(gameInvitations)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(
          and(
            eq(gameInvitations.roomCode, cleanCode),
            or(
              eq(gameInvitations.status, 'pending'),
              eq(gameInvitations.status, 'accepted')
            )
          )
        );
    }

    return await getRoomByCode(rows[0].roomCode);
  } catch (error) {
    console.error('Database upsertMultiplayerRoom failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to synchronize multiplayer room.';
    throw new Error(msg, { cause: error });
  }
}

export async function kickPartyRoomParticipant(input: {
  hostUid: string;
  roomCode: string;
  targetCoupleId?: number;
  targetUid?: string;
}) {
  const cleanCode = input.roomCode.trim().toUpperCase();
  const rows = await db.select().from(rooms).where(eq(rooms.roomCode, cleanCode));
  if (!rows.length) {
    throw new Error(`Room #${cleanCode} not found.`);
  }
  const room = rows[0];
  if (room.hostUid !== input.hostUid) {
    throw new Error('Only the Party Host can remove participants from the party.');
  }
  const players: RoomParticipantPayload[] = JSON.parse(room.playersJson || '[]');
  const teams: RoomCoupleTeamPayload[] = JSON.parse(room.teamsJson || '[]');
  const chat = JSON.parse(room.chatJson || '[]');

  const nextTeams = teams
    .filter((t) => {
      if (input.targetCoupleId && t.coupleId === input.targetCoupleId) return false;
      if (input.targetUid && t.members.some((m) => m.uid === input.targetUid)) return false;
      return true;
    })
    .map((t, idx) => ({ ...t, teamSlot: idx + 1 }));

  const allowedUids = new Set(
    nextTeams.flatMap((t) => t.members.map((m) => m.uid))
  );
  const nextPlayers = players.filter((p) => allowedUids.has(p.uid));

  chat.push({
    id: `kick-${Date.now()}`,
    sender: room.hostName,
    text: `Host updated the Party Roster (${nextTeams.length}/10 Couples seated).`,
    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  });

  await db
    .update(rooms)
    .set({
      playersJson: JSON.stringify(nextPlayers),
      teamsJson: JSON.stringify(nextTeams),
      chatJson: JSON.stringify(chat),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, cleanCode));

  return await getRoomByCode(cleanCode);
}

export async function seedDemoPartyCouples(_input: {
  hostUid: string;
  roomCode: string;
  targetCouples?: number;
}) {
  throw new Error(
    'Bots and simulated couples are disabled. Party Games require at least 3 real paired couples (6 registered human players) to join and ready up.'
  );
}

export async function recordPartyMatchResult(input: {
  actorUid: string;
  roomCode: string;
  gameId: string;
  durationSeconds?: number;
  standings: {
    rank: number;
    coupleId: number;
    coupleName: string;
    totalScore: number;
    members: { uid: string; username: string; avatar: string; individualScore?: number }[];
  }[];
}) {
  try {
    const cleanCode = input.roomCode.trim().toUpperCase();
    const existingMatches = await db
      .select()
      .from(partyMatches)
      .where(eq(partyMatches.roomCode, cleanCode));

    const gameDef = ALL_ARCADE_GAMES.find((g) => g.id === input.gameId);
    const sortedStandings = [...(input.standings || [])].sort(
      (a, b) => a.rank - b.rank || b.totalScore - a.totalScore
    );
    const winner = sortedStandings[0];

    let partyMatchRow = existingMatches[0] || null;

    if (!partyMatchRow) {
      const inserted = await db
        .insert(partyMatches)
        .values({
          roomCode: cleanCode,
          gameId: input.gameId,
          hostUid: input.actorUid,
          totalCouples: sortedStandings.length,
          totalPlayers: sortedStandings.reduce((acc, s) => acc + (s.members?.length || 2), 0),
          winningCoupleId: winner?.coupleId || 0,
          winningCoupleName: winner?.coupleName || 'Winning Couple',
          standingsJson: JSON.stringify(sortedStandings),
          durationSeconds: input.durationSeconds || 180,
        })
        .returning();
      partyMatchRow = inserted[0];

      // Award placement-tiered XP (1st: +60 XP, 2nd: +45 XP, 3rd: +35 XP, others: +25 XP)
      // Strict economy separation: 0 Coins and 0 Trophies for Party Games
      for (const standing of sortedStandings) {
        const xpReward = getPartyPlacementXp(standing.rank);
        const resultLabel = standing.rank === 1 ? 'win' : 'completed';

        for (const member of standing.members || []) {
          if (!member.uid || member.uid.startsWith('party_bot_')) continue;
          const uRows = await db.select().from(users).where(eq(users.uid, member.uid));
          if (!uRows.length) continue;
          const u = uRows[0];

          const beforeXp = calculateLevelFromXp(u.xp || 0);
          const nextTotalXp = Math.min(MAX_CUMULATIVE_XP, beforeXp.clampedTotalXp + xpReward);
          const afterXp = calculateLevelFromXp(nextTotalXp);
          const actualDelta = afterXp.clampedTotalXp - beforeXp.clampedTotalXp;

          await db
            .update(users)
            .set({
              xp: afterXp.clampedTotalXp,
              level: afterXp.level,
              wins: u.wins + (standing.rank === 1 ? 1 : 0),
              lastSeenAt: new Date(),
            })
            .where(eq(users.uid, member.uid));

          await db.insert(xpTransactions).values({
            userUid: member.uid,
            amount: actualDelta,
            xpBefore: beforeXp.clampedTotalXp,
            xpAfter: afterXp.clampedTotalXp,
            levelBefore: beforeXp.level,
            levelAfter: afterXp.level,
            txType: 'party_match_reward',
            referenceId: `party-${cleanCode}-${member.uid}`,
            description: `Party Game Rank #${standing.rank} in ${gameDef?.title || input.gameId} (${standing.coupleName})`,
          });

          await db.insert(gameRecords).values({
            userUid: member.uid,
            username: member.username || u.username,
            coupleId: standing.coupleId,
            opponentLabel: `${sortedStandings.length} Couples Party`,
            gameId: input.gameId,
            mode: 'party',
            result: resultLabel,
            score: standing.totalScore,
            xpEarned: actualDelta,
            coinsEarned: 0,
            trophiesDelta: 0,
            matchKey: `party-${cleanCode}`,
            durationSeconds: input.durationSeconds || 180,
            details: JSON.stringify({
              partyRank: standing.rank,
              totalCouples: sortedStandings.length,
              coupleName: standing.coupleName,
              individualScore: member.individualScore || 0,
            }),
          });

          await syncAndEvaluatePlayerChallenges(member.uid);
        }
      }
    }

    await db
      .update(rooms)
      .set({ status: 'finished', updatedAt: new Date() })
      .where(eq(rooms.roomCode, cleanCode));

    await db
      .update(gameInvitations)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(gameInvitations.roomCode, cleanCode),
          or(
            eq(gameInvitations.status, 'pending'),
            eq(gameInvitations.status, 'accepted')
          )
        )
      );

    const actorRows = await db.select().from(users).where(eq(users.uid, input.actorUid));
    const myStanding = sortedStandings.find((s) =>
      s.members?.some((m) => m.uid === input.actorUid)
    );
    const myXpEarned = getPartyPlacementXp(myStanding?.rank || 4);

    return {
      partyMatch: partyMatchRow,
      user: actorRows[0] ? sanitizeUserRow(actorRows[0]) : null,
      authoritativeRewards: {
        xpEarned: myXpEarned,
        coinsEarned: 0,
        trophiesDelta: 0,
        rank: myStanding?.rank || 1,
      },
    };
  } catch (error) {
    console.error('Database recordPartyMatchResult failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to record party game result.';
    throw new Error(msg, { cause: error });
  }
}

export async function getRoomByCode(roomCode: string) {
  try {
    const cleanCode = roomCode.trim().toUpperCase();
    const rows = await db.select().from(rooms).where(eq(rooms.roomCode, cleanCode));
    if (!rows.length) return null;
    const room = rows[0];

    // Hydrate participants and teams with live user profile photos, usernames, and online status
    const allUsers = await db.select().from(users);
    const allPhotos = await db.select().from(profilePictures);
    const photoMap = new Map(
      allPhotos
        .filter((p) => p.imageDataUrl && p.imageDataUrl.trim().length > 0)
        .map((p) => [p.userUid, p.imageDataUrl])
    );
    const userMap = new Map(
      allUsers.map((u) => {
        const sanitized = sanitizeUserRow(u);
        const photo = sanitized.customPhotoUrl || photoMap.get(u.uid) || '';
        return [u.uid, { ...sanitized, customPhotoUrl: photo }];
      })
    );

    let players: RoomParticipantPayload[] = [];
    let teams: RoomCoupleTeamPayload[] = [];
    try {
      players = JSON.parse(room.playersJson || '[]');
    } catch {
      players = [];
    }
    try {
      teams = JSON.parse(room.teamsJson || '[]');
    } catch {
      teams = [];
    }

    const hydratedPlayers = players
      .filter((p) => p.uid && !p.uid.startsWith('party_bot_') && !p.uid.startsWith('bot_'))
      .map((p) => {
        const live = userMap.get(p.uid);
        if (!live) return p;
        return {
          ...p,
          username: live.username,
          avatar: live.avatar,
          customPhotoUrl: live.customPhotoUrl || p.customPhotoUrl || '',
          equippedSkin: live.equippedSkin || p.equippedSkin,
          equippedBanner: live.equippedBanner || p.equippedBanner,
          online: Boolean(live.isOnline),
        };
      });

    const hydratedTeams = teams
      .filter((t) => !t.isDemoCouple)
      .map((t) => ({
        ...t,
        members: (t.members || []).map((m) => {
          const live = userMap.get(m.uid);
          if (!live) return m;
          return {
            ...m,
            username: live.username,
            avatar: live.avatar,
            customPhotoUrl: live.customPhotoUrl || m.customPhotoUrl || '',
            equippedSkin: live.equippedSkin || m.equippedSkin,
            equippedBanner: live.equippedBanner || m.equippedBanner,
            online: Boolean(live.isOnline),
          };
        }),
      }));

    return {
      ...room,
      playersJson: JSON.stringify(hydratedPlayers),
      teamsJson: JSON.stringify(hydratedTeams),
    };
  } catch (error) {
    console.error('Database getRoomByCode failed:', error);
    throw new Error('Failed to fetch room by code.', { cause: error });
  }
}

export function buildInitialMatchGameState(input: {
  gameId: string;
  mode: '1v1' | '2v2' | 'party';
  hostUid: string;
  players: RoomParticipantPayload[];
  teams: RoomCoupleTeamPayload[];
  settings?: Record<string, unknown>;
  existingState?: Record<string, unknown>;
}): Record<string, unknown> {
  const sessionSeed =
    typeof input.existingState?.sessionSeed === 'number' && input.existingState.sessionSeed > 0
      ? input.existingState.sessionSeed
      : generateFreshGameSeed();

  const hostPlayer =
    input.players.find((p) => p.uid === input.hostUid) || input.players[0] || null;
  const guestPlayer =
    input.players.find((p) => p.uid !== input.hostUid) || input.players[1] || null;

  const baseState: Record<string, unknown> = {
    ...(input.existingState || {}),
    sessionSeed,
    stateVersion: (Number(input.existingState?.stateVersion) || 0) + 1,
    startedAt: Date.now(),
    roundNumber: 1,
    player1Uid: hostPlayer?.uid || input.hostUid,
    player1Username: hostPlayer?.username || 'Player 1',
    player1Avatar: hostPlayer?.avatar || 'kitsune',
    player1CustomPhotoUrl: hostPlayer?.customPhotoUrl || '',
    player2Uid: guestPlayer?.uid || '',
    player2Username: guestPlayer?.username || 'Player 2',
    player2Avatar: guestPlayer?.avatar || 'star-cat',
    player2CustomPhotoUrl: guestPlayer?.customPhotoUrl || '',
    turnUid: hostPlayer?.uid || input.hostUid,
    turnSlot: 1,
  };

  if (input.gameId === 'chess') {
    const rawSettings = input.settings || {};
    const prefRaw = String(rawSettings.hostColorPreference || 'w').toLowerCase();
    const hostPlaysWhite =
      prefRaw === 'w' || prefRaw === 'white'
        ? true
        : prefRaw === 'b' || prefRaw === 'black'
        ? false
        : sessionSeed % 2 === 0;

    const whitePlayer = hostPlaysWhite ? hostPlayer : guestPlayer || hostPlayer;
    const blackPlayer = hostPlaysWhite ? guestPlayer : hostPlayer;

    const initialTimeMs = Math.max(
      30_000,
      Number(rawSettings.initialTimeMs || input.existingState?.initialTimeMs || 600_000)
    );
    const incrementSeconds = Math.max(
      0,
      Number(rawSettings.incrementSeconds ?? input.existingState?.incrementSeconds ?? 5)
    );
    const timePresetId = String(
      rawSettings.timePresetId || input.existingState?.timePresetId || 'rapid-10-0'
    );
    const timeControlLabel = String(
      rawSettings.timeControlLabel || input.existingState?.timeControlLabel || 'Rapid 10+0'
    );
    const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const nowTs = Date.now();

    return {
      ...baseState,
      fen: startFen,
      chessFen: startFen,
      pgn: '',
      turn: 'w',
      whiteUid: whitePlayer?.uid || input.hostUid,
      whiteUsername: whitePlayer?.username || 'White',
      whiteAvatar: whitePlayer?.avatar || 'kitsune',
      whiteCustomPhotoUrl: whitePlayer?.customPhotoUrl || '',
      blackUid: blackPlayer?.uid || '',
      blackUsername: blackPlayer?.username || 'Black',
      blackAvatar: blackPlayer?.avatar || 'star-cat',
      blackCustomPhotoUrl: blackPlayer?.customPhotoUrl || '',
      hostColorPreference: prefRaw,
      timePresetId,
      timeControlLabel,
      initialTimeMs,
      incrementSeconds,
      whiteTimeMs: initialTimeMs,
      blackTimeMs: initialTimeMs,
      lastMoveTimestamp: nowTs,
      turnStartedAt: nowTs,
      lastMove: null,
      moveHistorySan: [],
      moveHistory: [],
      capturedByWhite: [],
      capturedByBlack: [],
      drawOfferByUid: null,
      drawOfferByUsername: null,
      matchStatus: 'playing',
      winnerColor: null,
      winnerSide: null,
      winnerUid: null,
      endReason: '',
      gameOverReason: null,
      winnerLabel: null,
    };
  }

  return baseState;
}

export async function submitAuthoritativeChessAction(input: {
  actorUid: string;
  roomCode: string;
  actionType: 'move' | 'offer_draw' | 'respond_draw' | 'resign' | 'claim_timeout' | 'new_game';
  move?: { from: string; to: string; promotion?: 'q' | 'r' | 'b' | 'n' };
  acceptDraw?: boolean;
  timePresetId?: string;
  initialTimeMs?: number;
  incrementSeconds?: number;
  timeControlLabel?: string;
  hostColorPreference?: 'w' | 'b' | 'white' | 'black' | 'random';
}) {
  const cleanCode = input.roomCode.trim().toUpperCase();
  const hydratedRoom = await getRoomByCode(cleanCode);
  if (!hydratedRoom) {
    throw new Error(`Room #${cleanCode} not found.`);
  }

  const players: RoomParticipantPayload[] = JSON.parse(hydratedRoom.playersJson || '[]');
  const teams: RoomCoupleTeamPayload[] = JSON.parse(hydratedRoom.teamsJson || '[]');
  const settings: Record<string, unknown> = JSON.parse(hydratedRoom.settingsJson || '{}');
  const gameState: Record<string, unknown> = JSON.parse(hydratedRoom.gameStateJson || '{}');

  const isParticipant = players.some((p) => p.uid === input.actorUid);
  if (!isParticipant) {
    throw new Error('Forbidden: Only the two match participants can perform actions in this Chess match.');
  }

  if (players.length < 2) {
    throw new Error('Waiting for your human opponent to join the room before starting.');
  }

  const actorPlayer = players.find((p) => p.uid === input.actorUid)!;

  if (input.actionType === 'new_game') {
    const mergedSettings = {
      ...settings,
      ...(input.timePresetId ? { timePresetId: input.timePresetId } : {}),
      ...(input.initialTimeMs ? { initialTimeMs: input.initialTimeMs } : {}),
      ...(input.incrementSeconds !== undefined ? { incrementSeconds: input.incrementSeconds } : {}),
      ...(input.timeControlLabel ? { timeControlLabel: input.timeControlLabel } : {}),
      ...(input.hostColorPreference
        ? { hostColorPreference: input.hostColorPreference }
        : {
            // Swap colors on rematch by default
            hostColorPreference:
              gameState.whiteUid === hydratedRoom.hostUid ? 'b' : 'w',
          }),
    };

    const nextState = buildInitialMatchGameState({
      gameId: 'chess',
      mode: '1v1',
      hostUid: hydratedRoom.hostUid,
      players,
      teams,
      settings: mergedSettings,
      existingState: {
        stateVersion: Number(gameState.stateVersion || 1),
        sessionSeed: generateFreshGameSeed(),
      },
    });

    await db
      .update(rooms)
      .set({
        status: 'playing',
        settingsJson: JSON.stringify(mergedSettings),
        gameStateJson: JSON.stringify(nextState),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, cleanCode));

    return await getRoomByCode(cleanCode);
  }

  // Ensure White & Black UIDs are bound to the two human players
  const hostPlayer = players.find((p) => p.uid === hydratedRoom.hostUid) || players[0];
  const guestPlayer = players.find((p) => p.uid !== hydratedRoom.hostUid) || players[1];
  const whiteUid = String(gameState.whiteUid || hostPlayer.uid);
  const blackUid = String(
    gameState.blackUid && gameState.blackUid !== whiteUid
      ? gameState.blackUid
      : guestPlayer?.uid || ''
  );
  const whitePlayer = players.find((p) => p.uid === whiteUid) || hostPlayer;
  const blackPlayer = players.find((p) => p.uid === blackUid) || guestPlayer;

  const nowMs = Date.now();
  const initialTimeMs = Number(gameState.initialTimeMs || settings.initialTimeMs || 600_000);
  const incrementSeconds = Number(gameState.incrementSeconds ?? settings.incrementSeconds ?? 5);
  let whiteTimeMs = Number(gameState.whiteTimeMs ?? initialTimeMs);
  let blackTimeMs = Number(gameState.blackTimeMs ?? initialTimeMs);
  const lastMoveTimestamp = Number(gameState.lastMoveTimestamp || gameState.turnStartedAt || nowMs);
  const currentMatchStatus = String(gameState.matchStatus || 'playing');

  // Reconstruct authoritative Chess instance from PGN (for repetition & 50-move history) or FEN
  const chess = new Chess();
  const savedPgn = typeof gameState.pgn === 'string' ? gameState.pgn.trim() : '';
  const savedFen =
    typeof gameState.fen === 'string' && gameState.fen.trim()
      ? gameState.fen.trim()
      : typeof gameState.chessFen === 'string' && gameState.chessFen.trim()
      ? gameState.chessFen.trim()
      : 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  let loadedOk = false;
  if (savedPgn) {
    try {
      chess.loadPgn(savedPgn);
      loadedOk = true;
    } catch {
      loadedOk = false;
    }
  }
  if (!loadedOk) {
    try {
      chess.load(savedFen);
    } catch {
      chess.reset();
    }
  }

  const sideToMove = chess.turn(); // 'w' | 'b'
  const elapsedMs = currentMatchStatus === 'playing' ? Math.max(0, nowMs - lastMoveTimestamp) : 0;

  if (currentMatchStatus === 'playing') {
    if (sideToMove === 'w') {
      whiteTimeMs = Math.max(0, whiteTimeMs - elapsedMs);
    } else {
      blackTimeMs = Math.max(0, blackTimeMs - elapsedMs);
    }
  }

  const nextVersion = (Number(gameState.stateVersion) || 1) + 1;

  // Check if active player's clock has expired
  if (currentMatchStatus === 'playing' && (whiteTimeMs <= 0 || blackTimeMs <= 0)) {
    const whiteFlagged = whiteTimeMs <= 0;
    const winnerColor = whiteFlagged ? 'b' : 'w';
    const winnerPlayer = whiteFlagged ? blackPlayer : whitePlayer;
    const flaggedPlayer = whiteFlagged ? whitePlayer : blackPlayer;
    const reasonText = `@${flaggedPlayer.username} (${whiteFlagged ? 'White' : 'Black'}) ran out of time — @${winnerPlayer.username} wins on time!`;

    const timeoutState = {
      ...gameState,
      stateVersion: nextVersion,
      whiteUid,
      whiteUsername: whitePlayer.username,
      whiteAvatar: whitePlayer.avatar,
      whiteCustomPhotoUrl: whitePlayer.customPhotoUrl || '',
      blackUid,
      blackUsername: blackPlayer.username,
      blackAvatar: blackPlayer.avatar,
      blackCustomPhotoUrl: blackPlayer.customPhotoUrl || '',
      whiteTimeMs: whiteFlagged ? 0 : whiteTimeMs,
      blackTimeMs: whiteFlagged ? blackTimeMs : 0,
      lastMoveTimestamp: nowMs,
      turnStartedAt: nowMs,
      drawOfferByUid: null,
      drawOfferByUsername: null,
      matchStatus: 'gameover',
      winnerColor,
      winnerSide: winnerColor,
      winnerUid: winnerPlayer.uid,
      endReason: reasonText,
      gameOverReason: 'Time Out',
      winnerLabel: reasonText,
    };

    await db
      .update(rooms)
      .set({
        status: 'finished',
        gameStateJson: JSON.stringify(timeoutState),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, cleanCode));

    await db
      .update(gameInvitations)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(gameInvitations.roomCode, cleanCode),
          or(
            eq(gameInvitations.status, 'pending'),
            eq(gameInvitations.status, 'accepted')
          )
        )
      );

    return await getRoomByCode(cleanCode);
  }

  if (input.actionType === 'claim_timeout') {
    return await getRoomByCode(cleanCode);
  }

  if (currentMatchStatus !== 'playing') {
    return await getRoomByCode(cleanCode);
  }

  if (input.actionType === 'resign') {
    const actorIsWhite = input.actorUid === whiteUid;
    const winnerColor = actorIsWhite ? 'b' : 'w';
    const winnerPlayer = actorIsWhite ? blackPlayer : whitePlayer;
    const reasonText = `@${actorPlayer.username} (${actorIsWhite ? 'White' : 'Black'}) resigned — @${winnerPlayer.username} wins!`;

    const resignedState = {
      ...gameState,
      stateVersion: nextVersion,
      whiteUid,
      whiteUsername: whitePlayer.username,
      blackUid,
      blackUsername: blackPlayer.username,
      whiteTimeMs,
      blackTimeMs,
      lastMoveTimestamp: nowMs,
      turnStartedAt: nowMs,
      drawOfferByUid: null,
      drawOfferByUsername: null,
      matchStatus: 'gameover',
      winnerColor,
      winnerSide: winnerColor,
      winnerUid: winnerPlayer.uid,
      endReason: reasonText,
      gameOverReason: 'Resignation',
      winnerLabel: reasonText,
    };

    await db
      .update(rooms)
      .set({
        status: 'finished',
        gameStateJson: JSON.stringify(resignedState),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, cleanCode));

    await db
      .update(gameInvitations)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(gameInvitations.roomCode, cleanCode),
          or(
            eq(gameInvitations.status, 'pending'),
            eq(gameInvitations.status, 'accepted')
          )
        )
      );

    return await getRoomByCode(cleanCode);
  }

  if (input.actionType === 'offer_draw') {
    const drawOfferState = {
      ...gameState,
      stateVersion: nextVersion,
      whiteUid,
      whiteUsername: whitePlayer.username,
      blackUid,
      blackUsername: blackPlayer.username,
      whiteTimeMs,
      blackTimeMs,
      lastMoveTimestamp: nowMs,
      turnStartedAt: nowMs,
      drawOfferByUid: input.actorUid,
      drawOfferByUsername: actorPlayer.username,
    };

    await db
      .update(rooms)
      .set({
        gameStateJson: JSON.stringify(drawOfferState),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, cleanCode));

    return await getRoomByCode(cleanCode);
  }

  if (input.actionType === 'respond_draw') {
    const pendingOfferUid = String(gameState.drawOfferByUid || '');
    if (!pendingOfferUid || pendingOfferUid === input.actorUid) {
      throw new Error('No active draw offer from your opponent to respond to.');
    }

    const accepted = Boolean(input.acceptDraw);
    const reasonText = `Draw by mutual agreement between @${whitePlayer.username} and @${blackPlayer.username}.`;
    const respondedState = accepted
      ? {
          ...gameState,
          stateVersion: nextVersion,
          whiteTimeMs,
          blackTimeMs,
          lastMoveTimestamp: nowMs,
          turnStartedAt: nowMs,
          drawOfferByUid: null,
          drawOfferByUsername: null,
          matchStatus: 'gameover',
          winnerColor: 'draw',
          winnerSide: 'draw',
          winnerUid: null,
          endReason: reasonText,
          gameOverReason: 'Mutual Draw Agreement',
          winnerLabel: reasonText,
        }
      : {
          ...gameState,
          stateVersion: nextVersion,
          whiteTimeMs,
          blackTimeMs,
          lastMoveTimestamp: nowMs,
          turnStartedAt: nowMs,
          drawOfferByUid: null,
          drawOfferByUsername: null,
        };

    await db
      .update(rooms)
      .set({
        ...(accepted ? { status: 'finished' } : {}),
        gameStateJson: JSON.stringify(respondedState),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, cleanCode));

    if (accepted) {
      await db
        .update(gameInvitations)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(
          and(
            eq(gameInvitations.roomCode, cleanCode),
            or(
              eq(gameInvitations.status, 'pending'),
              eq(gameInvitations.status, 'accepted')
            )
          )
        );
    }

    return await getRoomByCode(cleanCode);
  }

  // actionType === 'move'
  if (!input.move || !input.move.from || !input.move.to) {
    throw new Error('Move coordinates (from, to) are required.');
  }

  if (sideToMove === 'w' && input.actorUid !== whiteUid) {
    throw new Error(`It is White’s turn (@${whitePlayer.username}). Please wait for your turn.`);
  }
  if (sideToMove === 'b' && input.actorUid !== blackUid) {
    throw new Error(`It is Black’s turn (@${blackPlayer.username}). Please wait for your turn.`);
  }

  let executedMove;
  try {
    executedMove = chess.move({
      from: input.move.from,
      to: input.move.to,
      promotion: input.move.promotion || 'q',
    });
  } catch {
    executedMove = null;
  }

  if (!executedMove) {
    throw new Error('Illegal chess move according to official FIDE rules.');
  }

  // Add increment to the player who just completed a legal move
  const incrementMs = incrementSeconds * 1000;
  if (sideToMove === 'w') {
    whiteTimeMs += incrementMs;
  } else {
    blackTimeMs += incrementMs;
  }

  // Compute captured pieces from full move history
  const verboseHistory = chess.history({ verbose: true });
  const capturedByWhite: string[] = [];
  const capturedByBlack: string[] = [];
  for (const m of verboseHistory) {
    if (m.captured) {
      if (m.color === 'w') capturedByWhite.push(m.captured);
      else capturedByBlack.push(m.captured);
    }
  }

  // Determine if the move ended the game
  let nextMatchStatus = 'playing';
  let winnerColor: 'w' | 'b' | 'draw' | null = null;
  let winnerUid: string | null = null;
  let endReason = '';
  let gameOverReason: string | null = null;

  if (chess.isCheckmate()) {
    nextMatchStatus = 'gameover';
    winnerColor = sideToMove;
    winnerUid = input.actorUid;
    gameOverReason = 'Checkmate';
    endReason = `Checkmate! @${actorPlayer.username} (${sideToMove === 'w' ? 'White' : 'Black'}) wins!`;
  } else if (chess.isStalemate()) {
    nextMatchStatus = 'gameover';
    winnerColor = 'draw';
    gameOverReason = 'Stalemate';
    endReason = 'Draw by Stalemate — no legal moves available.';
  } else if (chess.isThreefoldRepetition()) {
    nextMatchStatus = 'gameover';
    winnerColor = 'draw';
    gameOverReason = 'Threefold Repetition';
    endReason = 'Draw by Threefold Repetition.';
  } else if (chess.isInsufficientMaterial()) {
    nextMatchStatus = 'gameover';
    winnerColor = 'draw';
    gameOverReason = 'Insufficient Material';
    endReason = 'Draw by Insufficient Material.';
  } else if (chess.isDraw()) {
    nextMatchStatus = 'gameover';
    winnerColor = 'draw';
    gameOverReason = '50-Move Rule';
    endReason = 'Draw by 50-Move Rule.';
  }

  const nextFen = chess.fen();
  const nextHistorySan = chess.history();

  const nextState = {
    ...gameState,
    stateVersion: nextVersion,
    fen: nextFen,
    chessFen: nextFen,
    pgn: chess.pgn(),
    turn: chess.turn(),
    inCheck: chess.inCheck(),
    whiteUid,
    whiteUsername: whitePlayer.username,
    whiteAvatar: whitePlayer.avatar,
    whiteCustomPhotoUrl: whitePlayer.customPhotoUrl || '',
    blackUid,
    blackUsername: blackPlayer.username,
    blackAvatar: blackPlayer.avatar,
    blackCustomPhotoUrl: blackPlayer.customPhotoUrl || '',
    whiteTimeMs,
    blackTimeMs,
    lastMoveTimestamp: nowMs,
    turnStartedAt: nowMs,
    lastMove: {
      from: executedMove.from,
      to: executedMove.to,
      san: executedMove.san,
      color: executedMove.color,
      piece: executedMove.piece,
      captured: executedMove.captured || null,
      promotion: executedMove.promotion || null,
    },
    moveHistorySan: nextHistorySan,
    moveHistory: nextHistorySan,
    capturedByWhite,
    capturedByBlack,
    drawOfferByUid: null,
    drawOfferByUsername: null,
    matchStatus: nextMatchStatus,
    winnerColor,
    winnerSide: winnerColor,
    winnerUid,
    endReason,
    gameOverReason,
    winnerLabel: endReason || null,
  };

  await db
    .update(rooms)
    .set({
      ...(nextMatchStatus === 'gameover' ? { status: 'finished' } : {}),
      gameStateJson: JSON.stringify(nextState),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, cleanCode));

  if (nextMatchStatus === 'gameover') {
    await db
      .update(gameInvitations)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(gameInvitations.roomCode, cleanCode),
          or(
            eq(gameInvitations.status, 'pending'),
            eq(gameInvitations.status, 'accepted')
          )
        )
      );
  }

  return await getRoomByCode(cleanCode);
}

/* ============================================================================
   MATCH RESULTS (2V2-EXCLUSIVE COINS & COUPLE TROPHIES) & PROFILE UPDATES
   ============================================================================ */

export async function recordGameMatchResult(input: {
  userUid: string;
  username: string;
  coupleId?: number;
  opponentLabel?: string;
  gameId: string;
  mode: string;
  result: string;
  score: number;
  xpEarned?: number;
  coinsEarned?: number;
  matchKey?: string;
  durationSeconds?: number;
  details?: Record<string, unknown>;
}) {
  try {
    const coupleCtx = await getCoupleContextForUser(input.userUid);
    const normalizedMode =
      input.mode === '2v2_couple' || input.mode === '2v2'
        ? '2v2'
        : input.mode === '1v1'
        ? '1v1'
        : input.mode === 'cooperative' || input.mode === 'coop'
        ? 'coop'
        : 'single';

    if ((normalizedMode === '1v1' || normalizedMode === '2v2') && !coupleCtx.activeCouple) {
      throw new Error(
        'Couple pairing is mandatory to record 1v1 or 2v2 multiplayer matches.'
      );
    }

    const activeCoupleId =
      normalizedMode === 'single' ? 0 : input.coupleId || coupleCtx.activeCouple?.id || 0;

    const gameDef = ALL_ARCADE_GAMES.find((g) => g.id === input.gameId);
    const isWin = input.result === 'win' || input.result === 'completed';
    const isLoss = input.result === 'loss';
    const isDraw = input.result === 'draw';

    // Server-Authoritative Economy Enforcement:
    // - Single Player: 15-25 XP, 0 Coins, 0 Trophies
    // - 1v1 / Co-op (non-2v2): 20-30 XP, 0 Coins, 0 Trophies
    // - 2v2 Couple Mode:
    //     Win: +42 XP, +25 Coins, +30 Trophies
    //     Draw: +34 XP, +12 Coins, +6 Trophies
    //     Loss: -25 XP (unless protected by an armed Ranked Shield Card -> 0 XP lost), +8 Coins, -15 Trophies
    let authoritativeXp = 20;
    let authoritativeCoins = 0;
    let authoritativeTrophiesDelta = 0;

    if (normalizedMode === 'single') {
      const baseXp = gameDef?.xpReward || 18;
      authoritativeXp = Math.min(25, Math.max(15, isWin ? baseXp : Math.floor(baseXp * 0.7)));
      authoritativeCoins = 0;
      authoritativeTrophiesDelta = 0;
    } else if (normalizedMode === '1v1' || normalizedMode === 'coop') {
      const baseXp = gameDef?.xpReward || 24;
      authoritativeXp = Math.min(30, Math.max(18, isWin ? baseXp : isDraw ? 20 : 16));
      authoritativeCoins = 0;
      authoritativeTrophiesDelta = 0;
    } else if (normalizedMode === '2v2') {
      authoritativeXp = isWin ? 42 : isDraw ? 34 : -25;
      authoritativeCoins = isWin ? 25 : isDraw ? 12 : 8;
      authoritativeTrophiesDelta = isWin ? 30 : isDraw ? 6 : -15;
    }

    const cleanMatchKey =
      (input.matchKey || (input.details?.matchKey as string) || '').trim();

    // Anti-duplication check for 2v2 matches: if this couple already recorded this exact matchKey,
    // return existing state so both partners' browsers reporting completion never double-credits coins or trophies!
    if (normalizedMode === '2v2' && cleanMatchKey && activeCoupleId > 0) {
      const existingMatchRows = await db
        .select()
        .from(gameRecords)
        .where(
          and(
            eq(gameRecords.coupleId, activeCoupleId),
            eq(gameRecords.matchKey, cleanMatchKey)
          )
        );
      if (existingMatchRows.length > 0) {
        const currentUserRows = await db
          .select()
          .from(users)
          .where(eq(users.uid, input.userUid));
        return {
          record: existingMatchRows[0],
          user: currentUserRows[0] ? sanitizeUserRow(currentUserRows[0]) : null,
          deduplicated: true,
        };
      }
    }

    const existingUsers = await db
      .select()
      .from(users)
      .where(eq(users.uid, input.userUid));

    let updatedUser = existingUsers[0] || null;
    let actorShieldUsed = false;
    let actorActualXpDelta = authoritativeXp;

    if (updatedUser) {
      const beforeXpInfo = calculateLevelFromXp(updatedUser.xp || 0);
      const ownedShields = Math.max(0, Number(updatedUser.shieldCards) || 0);
      const hasArmedShield = Boolean(ownedShields > 0 && updatedUser.shieldCardArmed);

      let nextShieldCards = ownedShields;
      let nextShieldArmed = hasArmedShield;
      let targetXp = updatedUser.xp || 0;

      if (normalizedMode === '2v2' && isLoss) {
        if (hasArmedShield) {
          // Ranked Shield Card protects from XP loss on 2v2 loss and consumes 1 card
          actorShieldUsed = true;
          actorActualXpDelta = 0;
          nextShieldCards = Math.max(0, ownedShields - 1);
          nextShieldArmed = false;
          targetXp = beforeXpInfo.clampedTotalXp;
        } else {
          // Deduct up to 25 XP without dropping below current level floor
          const lossPenalty = Math.min(25, beforeXpInfo.currentLevelXp);
          actorActualXpDelta = -lossPenalty;
          targetXp = Math.max(beforeXpInfo.levelFloorTotalXp, beforeXpInfo.clampedTotalXp - lossPenalty);
        }
      } else {
        targetXp = Math.min(MAX_CUMULATIVE_XP, beforeXpInfo.clampedTotalXp + Math.max(0, authoritativeXp));
        actorActualXpDelta = targetXp - beforeXpInfo.clampedTotalXp;
      }

      const afterXpInfo = calculateLevelFromXp(targetXp);
      const coinClamp = clampCoinsToCapacity(updatedUser.coins || 0, authoritativeCoins);

      const updatedRows = await db
        .update(users)
        .set({
          xp: afterXpInfo.clampedTotalXp,
          level: afterXpInfo.level,
          coins: coinClamp.nextCoins,
          shieldCards: nextShieldCards,
          shieldCardArmed: nextShieldArmed,
          wins: updatedUser.wins + (isWin ? 1 : 0),
          losses: updatedUser.losses + (isLoss ? 1 : 0),
          draws: updatedUser.draws + (isDraw ? 1 : 0),
          presenceStatus: 'online',
          lastSeenAt: new Date(),
        })
        .where(eq(users.uid, input.userUid))
        .returning();
      updatedUser = updatedRows[0] || updatedUser;

      await db.insert(xpTransactions).values({
        userUid: input.userUid,
        amount: actorActualXpDelta,
        xpBefore: beforeXpInfo.clampedTotalXp,
        xpAfter: afterXpInfo.clampedTotalXp,
        levelBefore: beforeXpInfo.level,
        levelAfter: afterXpInfo.level,
        txType: actorShieldUsed
          ? '2v2_shield_protected'
          : normalizedMode === '2v2' && isLoss
          ? '2v2_loss_penalty'
          : 'match_reward',
        referenceId: cleanMatchKey || `match-${Date.now()}`,
        description: actorShieldUsed
          ? `Ranked Shield Card protected XP on 2v2 loss (${gameDef?.title || input.gameId})`
          : `${normalizedMode.toUpperCase()} Match (${gameDef?.title || input.gameId} · ${input.result.toUpperCase()})`,
      });

      if (actorShieldUsed) {
        await db.insert(itemTransactions).values({
          userUid: input.userUid,
          txType: 'shield_card_consumed',
          itemCategory: 'consumable',
          itemId: 'ranked-shield-card',
          itemName: 'Ranked Shield Card',
          rarity: 'Rare',
          quantityDelta: -1,
          coinsDelta: 0,
          wasDuplicate: false,
          description: `Ranked Shield Card consumed to prevent XP loss in 2v2 (${gameDef?.title || input.gameId})`,
        });
      }

      if (coinClamp.actualDelta > 0) {
        await db.insert(coinTransactions).values({
          userUid: input.userUid,
          coupleId: activeCoupleId,
          amount: coinClamp.actualDelta,
          balanceAfter: coinClamp.nextCoins,
          txType: '2v2_match_reward',
          referenceId: cleanMatchKey || `match-${Date.now()}`,
          description: `2v2 Couple Match (${gameDef?.title || input.gameId} · ${input.result.toUpperCase()})`,
        });
      }
    }

    const inserted = await db
      .insert(gameRecords)
      .values({
        userUid: input.userUid,
        username: input.username,
        coupleId: activeCoupleId,
        opponentLabel: input.opponentLabel || '',
        gameId: input.gameId,
        mode: normalizedMode,
        result: input.result,
        score: input.score,
        xpEarned: actorActualXpDelta,
        coinsEarned: authoritativeCoins,
        trophiesDelta: authoritativeTrophiesDelta,
        matchKey: cleanMatchKey,
        durationSeconds: input.durationSeconds ?? 60,
        details: JSON.stringify({
          ...(input.details ?? {}),
          shieldCardProtected: actorShieldUsed,
        }),
      })
      .returning();

    const partnerProfile =
      coupleCtx.activeCouple?.requesterUid === input.userUid
        ? coupleCtx.activeCouple?.partnerProfile
        : coupleCtx.activeCouple?.requesterProfile;

    // In 1v1 mode between paired partners, also record the respective individual result (0 coins, 0 trophies)
    if (normalizedMode === '1v1' && partnerProfile) {
      const partnerResult =
        input.result === 'win'
          ? 'loss'
          : input.result === 'loss'
          ? 'win'
          : input.result === 'draw'
          ? 'draw'
          : 'completed';
      const partnerXpGain = Math.max(15, Math.floor(Math.max(18, authoritativeXp) * 0.75));

      await db.insert(gameRecords).values({
        userUid: partnerProfile.uid,
        username: partnerProfile.username,
        coupleId: activeCoupleId,
        opponentLabel: input.username,
        gameId: input.gameId,
        mode: '1v1',
        result: partnerResult,
        score: Number((input.details as Record<string, unknown>)?.team2Score || 0),
        xpEarned: partnerXpGain,
        coinsEarned: 0,
        trophiesDelta: 0,
        matchKey: cleanMatchKey,
        durationSeconds: input.durationSeconds ?? 60,
        details: JSON.stringify({
          ...(input.details ?? {}),
          pairedDuelWith: input.username,
        }),
      });

      const partRows = await db
        .select()
        .from(users)
        .where(eq(users.uid, partnerProfile.uid));
      if (partRows[0]) {
        const pRow = partRows[0];
        const nextPXp = Math.min(MAX_CUMULATIVE_XP, (pRow.xp || 0) + partnerXpGain);
        const { level: nextPLevel, clampedTotalXp } = calculateLevelFromXp(nextPXp);
        await db
          .update(users)
          .set({
            xp: clampedTotalXp,
            level: nextPLevel,
            wins: pRow.wins + (partnerResult === 'win' ? 1 : 0),
            losses: pRow.losses + (partnerResult === 'loss' ? 1 : 0),
            draws: pRow.draws + (partnerResult === 'draw' ? 1 : 0),
          })
          .where(eq(users.uid, partnerProfile.uid));
      }
    }

    // In 2v2 Couple Mode, credit both partners' coins/XP AND update Couple Trophies on couple_pairings
    if (coupleCtx.activeCouple && normalizedMode === '2v2') {
      const c = coupleCtx.activeCouple;

      if (partnerProfile) {
        const partRows = await db
          .select()
          .from(users)
          .where(eq(users.uid, partnerProfile.uid));
        if (partRows[0]) {
          const pRow = partRows[0];
          const pBeforeXp = calculateLevelFromXp(pRow.xp || 0);
          const pOwnedShields = Math.max(0, Number(pRow.shieldCards) || 0);
          const pArmedShield = Boolean(pOwnedShields > 0 && pRow.shieldCardArmed);

          let pNextShields = pOwnedShields;
          let pNextArmed = pArmedShield;
          let pTargetXp = pBeforeXp.clampedTotalXp;
          let pActualXpDelta = authoritativeXp;
          let pShieldUsed = false;

          if (isLoss) {
            if (pArmedShield) {
              pShieldUsed = true;
              pActualXpDelta = 0;
              pNextShields = Math.max(0, pOwnedShields - 1);
              pNextArmed = false;
              pTargetXp = pBeforeXp.clampedTotalXp;
            } else {
              const pLossPenalty = Math.min(25, pBeforeXp.currentLevelXp);
              pActualXpDelta = -pLossPenalty;
              pTargetXp = Math.max(pBeforeXp.levelFloorTotalXp, pBeforeXp.clampedTotalXp - pLossPenalty);
            }
          } else {
            pTargetXp = Math.min(MAX_CUMULATIVE_XP, pBeforeXp.clampedTotalXp + Math.max(0, authoritativeXp));
            pActualXpDelta = pTargetXp - pBeforeXp.clampedTotalXp;
          }

          const pAfterXp = calculateLevelFromXp(pTargetXp);
          const pCoinClamp = clampCoinsToCapacity(pRow.coins || 0, authoritativeCoins);

          await db
            .update(users)
            .set({
              xp: pAfterXp.clampedTotalXp,
              level: pAfterXp.level,
              coins: pCoinClamp.nextCoins,
              shieldCards: pNextShields,
              shieldCardArmed: pNextArmed,
              wins: pRow.wins + (isWin ? 1 : 0),
              losses: pRow.losses + (isLoss ? 1 : 0),
              draws: pRow.draws + (isDraw ? 1 : 0),
            })
            .where(eq(users.uid, partnerProfile.uid));

          await db.insert(xpTransactions).values({
            userUid: partnerProfile.uid,
            amount: pActualXpDelta,
            xpBefore: pBeforeXp.clampedTotalXp,
            xpAfter: pAfterXp.clampedTotalXp,
            levelBefore: pBeforeXp.level,
            levelAfter: pAfterXp.level,
            txType: pShieldUsed
              ? '2v2_shield_protected'
              : isLoss
              ? '2v2_loss_penalty'
              : 'match_reward',
            referenceId: cleanMatchKey || `rec-${inserted[0].id}-partner`,
            description: pShieldUsed
              ? `Ranked Shield Card protected XP on 2v2 loss (${gameDef?.title || input.gameId})`
              : `2v2 Couple Match (${gameDef?.title || input.gameId} · ${input.result.toUpperCase()})`,
          });

          if (pShieldUsed) {
            await db.insert(itemTransactions).values({
              userUid: partnerProfile.uid,
              txType: 'shield_card_consumed',
              itemCategory: 'consumable',
              itemId: 'ranked-shield-card',
              itemName: 'Ranked Shield Card',
              rarity: 'Rare',
              quantityDelta: -1,
              coinsDelta: 0,
              wasDuplicate: false,
              description: `Ranked Shield Card consumed to prevent XP loss in 2v2 (${gameDef?.title || input.gameId})`,
            });
          }

          if (pCoinClamp.actualDelta > 0) {
            await db.insert(coinTransactions).values({
              userUid: partnerProfile.uid,
              coupleId: c.id,
              amount: pCoinClamp.actualDelta,
              balanceAfter: pCoinClamp.nextCoins,
              txType: '2v2_match_reward',
              referenceId: cleanMatchKey || `rec-${inserted[0].id}-partner`,
              description: `2v2 Couple Match (${gameDef?.title || input.gameId} · ${input.result.toUpperCase()})`,
            });
          }
        }
      }

      const nextCoupleXp = Math.max(0, c.coupleXp + Math.max(0, authoritativeXp));
      const { level: nextCoupleLevel } = calculateLevelFromXp(nextCoupleXp);
      const nextCoupleTrophies = Math.max(0, (c.coupleTrophies || 0) + authoritativeTrophiesDelta);
      const nextHighestTrophies = Math.max(c.highestTrophies || 0, nextCoupleTrophies);

      // Automatically promote coupleTitle if a new milestone threshold is reached
      let nextCoupleTitle = c.coupleTitle || 'Newborn Duo';
      for (const m of TROPHY_ROAD_MILESTONES) {
        if (nextHighestTrophies >= m.trophiesRequired && m.rewardType === 'title') {
          nextCoupleTitle = m.rewardCode;
        }
      }

      await db
        .update(couplePairings)
        .set({
          coupleXp: nextCoupleXp,
          coupleLevel: nextCoupleLevel,
          coupleTrophies: nextCoupleTrophies,
          highestTrophies: nextHighestTrophies,
          coupleTitle: nextCoupleTitle,
          coupleWins: c.coupleWins + (isWin ? 1 : 0),
          coupleLosses: c.coupleLosses + (isLoss ? 1 : 0),
          coupleDraws: c.coupleDraws + (isDraw ? 1 : 0),
          updatedAt: new Date(),
        })
        .where(eq(couplePairings.id, c.id));
    }

    // Automatically evaluate Daily, Weekly, and Monthly challenge progress for the player (and partner if multiplayer)
    await syncAndEvaluatePlayerChallenges(input.userUid);
    if (partnerProfile?.uid) {
      await syncAndEvaluatePlayerChallenges(partnerProfile.uid);
    }

    // If this match was played in a multiplayer room, finalize the room status and expire its invitations
    const detailRoomCode = String(
      (input.details as Record<string, unknown> | undefined)?.roomCode || ''
    )
      .trim()
      .toUpperCase();
    const extractedRoomCode =
      detailRoomCode ||
      (cleanMatchKey.startsWith('room-')
        ? cleanMatchKey.split('-')[1]?.trim().toUpperCase() || ''
        : '');
    if (extractedRoomCode) {
      await db
        .update(rooms)
        .set({ status: 'finished', updatedAt: new Date() })
        .where(eq(rooms.roomCode, extractedRoomCode));
      await db
        .update(gameInvitations)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(
          and(
            eq(gameInvitations.roomCode, extractedRoomCode),
            or(
              eq(gameInvitations.status, 'pending'),
              eq(gameInvitations.status, 'accepted')
            )
          )
        );
    }

    return {
      record: inserted[0],
      user: updatedUser ? sanitizeUserRow(updatedUser) : null,
      authoritativeRewards: {
        xpEarned: actorActualXpDelta,
        coinsEarned: authoritativeCoins,
        trophiesDelta: authoritativeTrophiesDelta,
        shieldCardProtected: actorShieldUsed,
      },
    };
  } catch (error) {
    console.error('Database recordGameMatchResult failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to record game result.';
    throw new Error(msg, { cause: error });
  }
}

export async function updatePlayerProfileFields(
  uid: string,
  updates: {
    avatar?: string;
    theme?: string;
    equippedSkin?: string;
    xp?: number;
    favoriteGames?: string[];
    unlockedItems?: string[];
    petState?: Record<string, unknown>;
  }
) {
  try {
    const existing = await db.select().from(users).where(eq(users.uid, uid));
    if (!existing.length) {
      throw new Error('Player profile not found.');
    }
    const current = existing[0];
    // Cap any pet-care XP increments so XP cannot be exploited
    const requestedXp = updates.xp !== undefined ? updates.xp : current.xp;
    const safeXp =
      requestedXp > current.xp ? Math.min(current.xp + 25, requestedXp) : current.xp;
    const { level } = calculateLevelFromXp(safeXp);

    let nextEquippedSkin = current.equippedSkin || 'skin-classic-notebook';
    if (updates.equippedSkin) {
      const unlockedList: string[] = (() => {
        try {
          return JSON.parse(current.unlockedItems || '[]');
        } catch {
          return [];
        }
      })();
      if (
        updates.equippedSkin === 'skin-classic-notebook' ||
        unlockedList.includes(updates.equippedSkin)
      ) {
        nextEquippedSkin = updates.equippedSkin;
      }
    }

    // Note: `coins` and `username` are strictly omitted here so clients cannot modify coins or bypass Rename Cards.
    const rows = await db
      .update(users)
      .set({
        avatar: updates.avatar ?? current.avatar,
        theme: updates.theme ?? current.theme,
        equippedSkin: nextEquippedSkin,
        xp: safeXp,
        level,
        favoriteGames: updates.favoriteGames
          ? JSON.stringify(updates.favoriteGames)
          : current.favoriteGames,
        unlockedItems: updates.unlockedItems
          ? JSON.stringify(updates.unlockedItems)
          : current.unlockedItems,
        petState: updates.petState
          ? JSON.stringify(updates.petState)
          : current.petState,
        lastSeenAt: new Date(),
      })
      .where(eq(users.uid, uid))
      .returning();

    if (updates.petState) {
      await recordPetCareChallengeIncrement(uid);
    }

    return sanitizeUserRow(rows[0]);
  } catch (error) {
    console.error('Database updatePlayerProfileFields failed:', error);
    throw new Error('Failed to update player profile.', { cause: error });
  }
}

export async function addPersonalizedItem(input: {
  creatorUid: string;
  category: string;
  title: string;
  payload: Record<string, unknown>;
}) {
  try {
    const coupleCtx = await getCoupleContextForUser(input.creatorUid);
    const rows = await db
      .insert(personalizedContent)
      .values({
        creatorUid: input.creatorUid,
        coupleId: coupleCtx.activeCouple?.id || 0,
        category: input.category,
        title: input.title,
        payloadJson: JSON.stringify(input.payload),
      })
      .returning();
    return rows[0];
  } catch (error) {
    console.error('Database addPersonalizedItem failed:', error);
    throw new Error('Failed to save personalized arcade item.', { cause: error });
  }
}

/* ============================================================================
   REAL ONLINE PRESENCE, TROPHY-BASED 2v2 MATCHMAKING & USERNAME INVITATIONS
   ============================================================================ */

export async function isCoupleCurrentlyInActiveMatch(
  uidA: string,
  uidB: string,
  excludeRoomCode?: string
): Promise<{ inMatch: boolean; roomCode: string }> {
  const recentRooms = await db
    .select()
    .from(rooms)
    .where(eq(rooms.status, 'playing'))
    .orderBy(desc(rooms.updatedAt))
    .limit(25);

  const fifteenMinsAgo = Date.now() - 15 * 60_000;

  for (const r of recentRooms) {
    if (excludeRoomCode && r.roomCode === excludeRoomCode) continue;
    const updatedTs = r.updatedAt ? new Date(r.updatedAt).getTime() : 0;
    if (updatedTs < fifteenMinsAgo) continue;
    try {
      const gs = JSON.parse(r.gameStateJson || '{}') as Record<string, unknown>;
      if (
        gs.matchStatus === 'gameover' ||
        gs.phase === 'finished' ||
        Boolean(gs.matchOutcome)
      ) {
        // Automatically finalize any room whose gameState indicates the match already ended
        await db
          .update(rooms)
          .set({ status: 'finished', updatedAt: new Date() })
          .where(eq(rooms.roomCode, r.roomCode));
        continue;
      }

      const players: RoomParticipantPayload[] = JSON.parse(r.playersJson || '[]');
      const hasMember = players.some(
        (p) => (uidA && p.uid === uidA) || (uidB && p.uid === uidB)
      );
      if (hasMember) {
        return { inMatch: true, roomCode: r.roomCode };
      }
    } catch {
      // ignore malformed json
    }
  }
  return { inMatch: false, roomCode: '' };
}

export async function updateUserPresenceHeartbeat(input: {
  uid: string;
  presenceStatus?: 'online' | 'in_queue' | 'in_match' | 'offline';
  activeRoomCode?: string;
}) {
  try {
    const now = new Date();
    const existing = await db.select().from(users).where(eq(users.uid, input.uid));
    if (!existing.length) return null;

    const nextStatus = input.presenceStatus || existing[0].presenceStatus || 'online';
    const nextRoomCode =
      input.activeRoomCode !== undefined ? input.activeRoomCode : existing[0].activeRoomCode;

    const updated = await db
      .update(users)
      .set({
        lastSeenAt: now,
        presenceStatus: nextStatus === 'offline' ? 'offline' : nextStatus,
        activeRoomCode: nextRoomCode,
      })
      .where(eq(users.uid, input.uid))
      .returning();

    const coupleCtx = await getCoupleContextForUser(input.uid);

    if (input.presenceStatus === 'offline' && coupleCtx.activeCouple) {
      await db
        .update(matchmakingQueue)
        .set({ status: 'cancelled', updatedAt: now })
        .where(
          and(
            eq(matchmakingQueue.coupleId, coupleCtx.activeCouple.id),
            eq(matchmakingQueue.status, 'searching')
          )
        );
    } else if (coupleCtx.activeCouple) {
      await db
        .update(matchmakingQueue)
        .set({ heartbeatAt: now, updatedAt: now })
        .where(
          and(
            eq(matchmakingQueue.coupleId, coupleCtx.activeCouple.id),
            eq(matchmakingQueue.status, 'searching')
          )
        );
    }

    return {
      profile: sanitizeUserRow(updated[0]),
      coupleContext: coupleCtx,
    };
  } catch (error) {
    console.error('Database updateUserPresenceHeartbeat failed:', error);
    return null;
  }
}

async function expireStaleMatchmakingEntries() {
  const allSearching = await db
    .select()
    .from(matchmakingQueue)
    .where(eq(matchmakingQueue.status, 'searching'));

  const now = Date.now();
  for (const entry of allSearching) {
    const hb = entry.heartbeatAt ? new Date(entry.heartbeatAt).getTime() : 0;
    if (now - hb > ONLINE_HEARTBEAT_WINDOW_MS) {
      await db
        .update(matchmakingQueue)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(eq(matchmakingQueue.id, entry.id));
    }
  }
}

async function expireStaleGameInvitations() {
  const pendingRows = await db
    .select()
    .from(gameInvitations)
    .where(eq(gameInvitations.status, 'pending'));

  const fiveMinutesAgo = Date.now() - 5 * 60_000;
  const twentyFourHoursAgo = Date.now() - 24 * 60 * 60_000;
  for (const inv of pendingRows) {
    const createdTs = inv.createdAt ? new Date(inv.createdAt).getTime() : Date.now();
    const cutoff =
      inv.inviteType === 'couple_request' ? twentyFourHoursAgo : fiveMinutesAgo;
    if (createdTs < cutoff) {
      await db
        .update(gameInvitations)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(eq(gameInvitations.id, inv.id));

      if (inv.inviteType === 'couple_request' && inv.roomCode) {
        await db
          .update(couplePairings)
          .set({ status: 'unpaired', updatedAt: new Date() })
          .where(
            and(
              eq(couplePairings.pairingCode, inv.roomCode),
              or(
                eq(couplePairings.status, 'pending_partner'),
                eq(couplePairings.status, 'pending_requester_confirm')
              )
            )
          );
      }
    }
  }
}

export async function get2v2CoupleTeamLobby(actorUid: string, gameId?: string) {
  const coupleCtx = await getCoupleContextForUser(actorUid);
  if (!coupleCtx.activeCouple || coupleCtx.activeCouple.status !== 'active') {
    return null;
  }
  const c = coupleCtx.activeCouple;
  const reqProfile = c.requesterProfile;
  const partProfile = c.partnerProfile;
  if (!reqProfile || !partProfile) return null;

  const existingRows = await db
    .select()
    .from(coupleTeamLobbies)
    .where(eq(coupleTeamLobbies.coupleId, c.id));

  let row = existingRows[0];
  const fallbackGameId = gameId || 'word-orbit-relay';

  if (!row) {
    const inserted = await db
      .insert(coupleTeamLobbies)
      .values({
        coupleId: c.id,
        gameId: fallbackGameId,
        hostUid: c.requesterUid,
        partnerUid: c.partnerUid,
        partnerInviteStatus: 'none',
        hostReady: false,
        partnerReady: false,
        updatedAt: new Date(),
        createdAt: new Date(),
      })
      .returning();
    row = inserted[0];
  } else if (gameId && row.gameId !== gameId) {
    const updated = await db
      .update(coupleTeamLobbies)
      .set({
        gameId,
        updatedAt: new Date(),
      })
      .where(eq(coupleTeamLobbies.id, row.id))
      .returning();
    row = updated[0] || row;
  }

  const hostProfile = row.hostUid === reqProfile.uid ? reqProfile : partProfile;
  const partnerProfile = row.hostUid === reqProfile.uid ? partProfile : reqProfile;
  const bothOnline = Boolean(hostProfile.isOnline && partnerProfile.isOnline);
  const bothReady =
    row.partnerInviteStatus === 'accepted' &&
    Boolean(row.hostReady) &&
    Boolean(row.partnerReady) &&
    bothOnline;

  return {
    id: row.id,
    coupleId: c.id,
    coupleName: c.coupleName,
    coupleTitle: c.coupleTitle || 'Newborn Duo',
    coupleTrophies: c.coupleTrophies || 0,
    equippedCoupleSkin: c.equippedCoupleSkin || 'skin-classic-notebook',
    equippedBanner: c.coupleBanner || 'banner-none',
    gameId: row.gameId || fallbackGameId,
    hostUid: row.hostUid,
    partnerUid: row.partnerUid,
    partnerInviteStatus: (row.partnerInviteStatus || 'none') as
      | 'none'
      | 'pending'
      | 'accepted'
      | 'declined',
    hostReady: Boolean(row.hostReady),
    partnerReady: Boolean(row.partnerReady),
    bothOnline,
    bothReady,
    hostProfile: {
      uid: hostProfile.uid,
      username: hostProfile.username,
      avatar: hostProfile.avatar,
      customPhotoUrl: hostProfile.customPhotoUrl || '',
      equippedSkin: hostProfile.equippedSkin || 'skin-classic-notebook',
      shieldCards: hostProfile.shieldCards ?? 0,
      shieldCardArmed: Boolean(hostProfile.shieldCardArmed),
      isOnline: Boolean(hostProfile.isOnline),
      ready: Boolean(row.hostReady),
    },
    partnerProfile: {
      uid: partnerProfile.uid,
      username: partnerProfile.username,
      avatar: partnerProfile.avatar,
      customPhotoUrl: partnerProfile.customPhotoUrl || '',
      equippedSkin: partnerProfile.equippedSkin || 'skin-classic-notebook',
      shieldCards: partnerProfile.shieldCards ?? 0,
      shieldCardArmed: Boolean(partnerProfile.shieldCardArmed),
      isOnline: Boolean(partnerProfile.isOnline),
      ready: Boolean(row.partnerReady),
    },
    updatedAt: row.updatedAt,
  };
}

export async function invitePartnerTo2v2Team(input: {
  actorUid: string;
  gameId: string;
}) {
  const coupleCtx = await getCoupleContextForUser(input.actorUid);
  if (!coupleCtx.activeCouple || coupleCtx.activeCouple.status !== 'active') {
    throw new Error(
      'Only actively paired couples can form a 2v2 Couple Team. Pair with your partner first in Profile & Couple.'
    );
  }
  const c = coupleCtx.activeCouple;
  const actorIsReq = c.requesterUid === input.actorUid;
  const hostProfile = actorIsReq ? c.requesterProfile : c.partnerProfile;
  const partnerProfile = actorIsReq ? c.partnerProfile : c.requesterProfile;

  if (!hostProfile || !partnerProfile) {
    throw new Error('Both paired partners must have registered accounts.');
  }

  const existingRows = await db
    .select()
    .from(coupleTeamLobbies)
    .where(eq(coupleTeamLobbies.coupleId, c.id));

  if (!existingRows.length) {
    await db.insert(coupleTeamLobbies).values({
      coupleId: c.id,
      gameId: input.gameId,
      hostUid: hostProfile.uid,
      partnerUid: partnerProfile.uid,
      partnerInviteStatus: 'pending',
      hostReady: false,
      partnerReady: false,
      updatedAt: new Date(),
      createdAt: new Date(),
    });
  } else {
    await db
      .update(coupleTeamLobbies)
      .set({
        gameId: input.gameId,
        hostUid: hostProfile.uid,
        partnerUid: partnerProfile.uid,
        partnerInviteStatus: 'pending',
        hostReady: false,
        partnerReady: false,
        updatedAt: new Date(),
      })
      .where(eq(coupleTeamLobbies.id, existingRows[0].id));
  }

  // Cancel any older pending 2v2_partner_team invites for this couple
  await db
    .update(gameInvitations)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(
      and(
        eq(gameInvitations.senderCoupleId, c.id),
        eq(gameInvitations.inviteType, '2v2_partner_team'),
        eq(gameInvitations.status, 'pending')
      )
    );

  await db.insert(gameInvitations).values({
    inviteType: '2v2_partner_team',
    senderUid: hostProfile.uid,
    senderUsername: hostProfile.username,
    senderAvatar: hostProfile.avatar,
    senderCoupleId: c.id,
    senderCoupleName: c.coupleName,
    targetUid: partnerProfile.uid,
    targetUsername: partnerProfile.username,
    targetCoupleId: c.id,
    targetCoupleName: c.coupleName,
    gameId: input.gameId,
    roomCode: `TEAM-${c.id}`,
    status: 'pending',
  });

  return await get2v2CoupleTeamLobby(input.actorUid, input.gameId);
}

export async function respondPartnerTo2v2Team(input: {
  actorUid: string;
  accept: boolean;
  gameId?: string;
}) {
  const coupleCtx = await getCoupleContextForUser(input.actorUid);
  if (!coupleCtx.activeCouple || coupleCtx.activeCouple.status !== 'active') {
    throw new Error('No active couple pairing found.');
  }
  const c = coupleCtx.activeCouple;
  const isMember = c.requesterUid === input.actorUid || c.partnerUid === input.actorUid;
  if (!isMember) {
    throw new Error('Only the paired partner can respond to this 2v2 team invitation.');
  }

  const existingRows = await db
    .select()
    .from(coupleTeamLobbies)
    .where(eq(coupleTeamLobbies.coupleId, c.id));

  const nextStatus = input.accept ? 'accepted' : 'declined';

  if (!existingRows.length) {
    await db.insert(coupleTeamLobbies).values({
      coupleId: c.id,
      gameId: input.gameId || 'word-orbit-relay',
      hostUid: c.requesterUid === input.actorUid ? c.partnerUid : c.requesterUid,
      partnerUid: input.actorUid,
      partnerInviteStatus: nextStatus,
      hostReady: false,
      partnerReady: false,
      updatedAt: new Date(),
      createdAt: new Date(),
    });
  } else {
    await db
      .update(coupleTeamLobbies)
      .set({
        partnerInviteStatus: nextStatus,
        hostReady: false,
        partnerReady: false,
        updatedAt: new Date(),
      })
      .where(eq(coupleTeamLobbies.id, existingRows[0].id));
  }

  await db
    .update(gameInvitations)
    .set({ status: nextStatus, updatedAt: new Date() })
    .where(
      and(
        eq(gameInvitations.senderCoupleId, c.id),
        eq(gameInvitations.inviteType, '2v2_partner_team'),
        eq(gameInvitations.status, 'pending')
      )
    );

  return await get2v2CoupleTeamLobby(input.actorUid, input.gameId);
}

export async function toggle2v2TeamReady(input: {
  actorUid: string;
  ready?: boolean;
  gameId?: string;
}) {
  const lobby = await get2v2CoupleTeamLobby(input.actorUid, input.gameId);
  if (!lobby) {
    throw new Error('Only actively paired couples can ready up for 2v2 matchmaking.');
  }

  if (lobby.partnerInviteStatus !== 'accepted') {
    throw new Error(
      'Your paired partner must first accept the 2v2 Team Invitation before either partner can click Ready.'
    );
  }

  const isHost = lobby.hostUid === input.actorUid;
  const isPartner = lobby.partnerUid === input.actorUid;
  if (!isHost && !isPartner) {
    throw new Error('Unrelated users cannot join or ready up in a paired couple team.');
  }

  const nextHostReady = isHost
    ? input.ready !== undefined
      ? input.ready
      : !lobby.hostReady
    : lobby.hostReady;
  const nextPartnerReady = isPartner
    ? input.ready !== undefined
      ? input.ready
      : !lobby.partnerReady
    : lobby.partnerReady;

  await db
    .update(coupleTeamLobbies)
    .set({
      hostReady: nextHostReady,
      partnerReady: nextPartnerReady,
      updatedAt: new Date(),
    })
    .where(eq(coupleTeamLobbies.id, lobby.id));

  return await get2v2CoupleTeamLobby(input.actorUid, input.gameId);
}

export async function getMatchmakingStateForUser(actorUid: string) {
  try {
    await expireStaleMatchmakingEntries();
    await expireStaleGameInvitations();
    const coupleCtx = await getCoupleContextForUser(actorUid);

    const activeQueues = await db
      .select()
      .from(matchmakingQueue)
      .where(eq(matchmakingQueue.status, 'searching'))
      .orderBy(desc(matchmakingQueue.createdAt));

    const queue1v1Count = activeQueues.filter((q) => q.queueMode === '1v1').length;
    const queue2v2Count = activeQueues.filter((q) => q.queueMode === '2v2').length;

    const c = coupleCtx.activeCouple;
    const rawOutgoingRows = await db
      .select()
      .from(gameInvitations)
      .where(
        c
          ? or(
              eq(gameInvitations.senderUid, actorUid),
              and(
                eq(gameInvitations.senderCoupleId, c.id),
                eq(gameInvitations.inviteType, '2v2')
              )
            )
          : eq(gameInvitations.senderUid, actorUid)
      )
      .orderBy(desc(gameInvitations.createdAt))
      .limit(12);

    // Filter out accepted invitations whose underlying room has already finished or expired
    const outgoingRows: typeof rawOutgoingRows = [];
    for (const inv of rawOutgoingRows) {
      if (inv.status === 'accepted' && inv.roomCode && !inv.roomCode.startsWith('TEAM-')) {
        const invRoom = await getRoomByCode(inv.roomCode);
        if (!invRoom || invRoom.status === 'finished' || invRoom.status === 'expired') {
          continue;
        }
        try {
          const gs = JSON.parse(invRoom.gameStateJson || '{}') as Record<string, unknown>;
          if (gs.matchStatus === 'gameover' || gs.phase === 'finished' || Boolean(gs.matchOutcome)) {
            continue;
          }
        } catch {
          // ignore
        }
      }
      outgoingRows.push(inv);
    }

    if (!c) {
      return {
        myQueueEntry: null,
        matchedRoom: null,
        activeMatchRoom: null,
        queueCounts: { queue1v1Count, queue2v2Count },
        partnerOnline: false,
        coupleAvailable: false,
        coupleTeamLobby: null,
        outgoingInvitations: outgoingRows,
      };
    }

    const partnerProfile =
      c.requesterUid === actorUid ? c.partnerProfile : c.requesterProfile;
    const requesterOnline = Boolean(c.requesterProfile?.isOnline);
    const partnerOnline = Boolean(partnerProfile?.isOnline);
    const activeMatchCheck = await isCoupleCurrentlyInActiveMatch(
      c.requesterUid,
      c.partnerUid
    );

    const coupleTeamLobby = await get2v2CoupleTeamLobby(actorUid);

    const myEntries = await db
      .select()
      .from(matchmakingQueue)
      .where(eq(matchmakingQueue.coupleId, c.id))
      .orderBy(desc(matchmakingQueue.updatedAt))
      .limit(5);

    const activeEntry =
      myEntries.find(
        (e) =>
          e.status === 'searching' ||
          e.status === 'match_found' ||
          e.status === 'match_starting'
      ) || null;

    if (activeEntry && activeEntry.status === 'searching' && activeEntry.queueMode === '2v2') {
      if (!requesterOnline || !partnerOnline) {
        await db
          .update(matchmakingQueue)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(eq(matchmakingQueue.id, activeEntry.id));
        return {
          myQueueEntry: { ...activeEntry, status: 'cancelled' },
          matchedRoom: null,
          activeMatchRoom: null,
          queueCounts: { queue1v1Count, queue2v2Count },
          partnerOnline,
          coupleAvailable: false,
          coupleTeamLobby,
          outgoingInvitations: outgoingRows,
        };
      }
      await tryMatch2v2Couples(activeEntry.id);
    } else if (activeEntry && activeEntry.status === 'searching' && activeEntry.queueMode === '1v1') {
      if (requesterOnline && partnerOnline && !activeMatchCheck.inMatch) {
        await matchPairedPartnersFor1v1(activeEntry.id);
      }
    }

    const refreshedEntries = activeEntry
      ? await db
          .select()
          .from(matchmakingQueue)
          .where(eq(matchmakingQueue.id, activeEntry.id))
      : [];
    const latestEntry = refreshedEntries[0] || activeEntry;

    let matchedRoom = null;
    let effectiveQueueEntry = latestEntry;
    if (effectiveQueueEntry && effectiveQueueEntry.matchedRoomCode) {
      const candidateRoom = await getRoomByCode(effectiveQueueEntry.matchedRoomCode);
      const isRoomFinished = (() => {
        if (!candidateRoom) return true;
        if (candidateRoom.status === 'finished' || candidateRoom.status === 'expired') {
          return true;
        }
        try {
          const gs = JSON.parse(candidateRoom.gameStateJson || '{}') as Record<string, unknown>;
          return (
            gs.matchStatus === 'gameover' ||
            gs.phase === 'finished' ||
            Boolean(gs.matchOutcome)
          );
        } catch {
          return false;
        }
      })();
      if (isRoomFinished) {
        await db
          .update(matchmakingQueue)
          .set({ status: 'completed', updatedAt: new Date() })
          .where(eq(matchmakingQueue.id, effectiveQueueEntry.id));
        effectiveQueueEntry = null;
        matchedRoom = null;
      } else {
        matchedRoom = candidateRoom;
      }
    }

    let activeMatchRoom = null;
    if (activeMatchCheck.inMatch && activeMatchCheck.roomCode) {
      activeMatchRoom = await getRoomByCode(activeMatchCheck.roomCode);
    }

    const waitSeconds =
      effectiveQueueEntry && effectiveQueueEntry.createdAt
        ? Math.max(0, Math.floor((Date.now() - new Date(effectiveQueueEntry.createdAt).getTime()) / 1000))
        : 0;
    const allowedTrophyRange = 150 + Math.floor(waitSeconds / 10) * 100;

    return {
      myQueueEntry: effectiveQueueEntry
        ? {
            ...effectiveQueueEntry,
            allowedTrophyRange,
            waitSeconds,
            opponentProfiles: JSON.parse(effectiveQueueEntry.opponentProfilesJson || '[]'),
          }
        : null,
      matchedRoom,
      activeMatchRoom,
      queueCounts: { queue1v1Count, queue2v2Count },
      partnerOnline,
      bothPartnersOnline: requesterOnline && partnerOnline,
      coupleInActiveMatch: activeMatchCheck.inMatch,
      activeMatchRoomCode: activeMatchCheck.roomCode,
      coupleAvailable: requesterOnline && partnerOnline && !activeMatchCheck.inMatch,
      coupleTeamLobby,
      outgoingInvitations: outgoingRows,
    };
  } catch (error) {
    console.error('Database getMatchmakingStateForUser failed:', error);
    throw new Error('Failed to poll matchmaking status.', { cause: error });
  }
}

async function matchPairedPartnersFor1v1(queueId: number) {
  const rows = await db
    .select()
    .from(matchmakingQueue)
    .where(eq(matchmakingQueue.id, queueId));
  if (!rows.length || rows[0].status !== 'searching') return null;
  const entry = rows[0];

  const createdRoom = await createValidatedMultiplayerRoom({
    hostUid: entry.requesterUid,
    gameId: entry.gameId,
    mode: '1v1',
    visibility: 'private',
    settings: { matchmaking: '1v1_paired_couple', format: 'Standard Match (Best of 3)' },
    includePairedPartner: true,
    internalAllow1v1: true,
  });

  const players: RoomParticipantPayload[] = JSON.parse(createdRoom.playersJson || '[]');
  const teams: RoomCoupleTeamPayload[] = JSON.parse(createdRoom.teamsJson || '[]');
  const settings: Record<string, unknown> = JSON.parse(createdRoom.settingsJson || '{}');
  const initialState = buildInitialMatchGameState({
    gameId: entry.gameId,
    mode: '1v1',
    hostUid: createdRoom.hostUid,
    players,
    teams,
    settings,
  });

  await db
    .update(rooms)
    .set({
      status: 'playing',
      gameStateJson: JSON.stringify(initialState),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, createdRoom.roomCode));

  const opponentProfiles = [
    {
      uid: entry.partnerUid,
      username: entry.partnerUsername,
      avatar: entry.partnerAvatar,
    },
  ];

  const updated = await db
    .update(matchmakingQueue)
    .set({
      status: 'match_found',
      matchedRoomCode: createdRoom.roomCode,
      opponentCoupleId: entry.coupleId,
      opponentCoupleName: `${entry.partnerUsername} (Paired Partner)`,
      opponentProfilesJson: JSON.stringify(opponentProfiles),
      updatedAt: new Date(),
    })
    .where(eq(matchmakingQueue.id, entry.id))
    .returning();

  return updated[0];
}

async function tryMatch2v2Couples(queueId: number) {
  const myRows = await db
    .select()
    .from(matchmakingQueue)
    .where(eq(matchmakingQueue.id, queueId));
  if (!myRows.length || myRows[0].status !== 'searching') return null;
  const myEntry = myRows[0];

  const myCreatedMs = myEntry.createdAt ? new Date(myEntry.createdAt).getTime() : Date.now();
  const waitSeconds = Math.max(0, Math.floor((Date.now() - myCreatedMs) / 1000));
  // Trophy matchmaking range starts at ±150 trophies and expands by +100 every 10 seconds in queue
  const myAllowedRange = 150 + Math.floor(waitSeconds / 10) * 100;

  const candidates = await db
    .select()
    .from(matchmakingQueue)
    .where(
      and(
        eq(matchmakingQueue.queueMode, '2v2'),
        eq(matchmakingQueue.status, 'searching'),
        ne(matchmakingQueue.coupleId, myEntry.coupleId)
      )
    );

  // Sort candidates by closest trophy count first (Trophy-Based 2v2 Matchmaking)
  const sortedCandidates = [...candidates].sort((a, b) => {
    const diffA = Math.abs((a.coupleTrophies || 0) - (myEntry.coupleTrophies || 0));
    const diffB = Math.abs((b.coupleTrophies || 0) - (myEntry.coupleTrophies || 0));
    return diffA - diffB;
  });

  for (const candidate of sortedCandidates) {
    if (candidate.gameId !== myEntry.gameId) continue;

    const candCreatedMs = candidate.createdAt
      ? new Date(candidate.createdAt).getTime()
      : Date.now();
    const candWaitSec = Math.max(0, Math.floor((Date.now() - candCreatedMs) / 1000));
    const candAllowedRange = 150 + Math.floor(candWaitSec / 10) * 100;
    const effectiveRange = Math.max(myAllowedRange, candAllowedRange);

    const trophyDiff = Math.abs(
      (candidate.coupleTrophies || 0) - (myEntry.coupleTrophies || 0)
    );
    if (trophyDiff > effectiveRange) {
      continue;
    }

    // Verify both partners of candidate couple are online and not in an active match
    const candCoupleCtx = await getCoupleContextForUser(candidate.requesterUid);
    if (!candCoupleCtx.activeCouple || candCoupleCtx.activeCouple.id !== candidate.coupleId) {
      continue;
    }
    const candReqOnline = Boolean(candCoupleCtx.activeCouple.requesterProfile?.isOnline);
    const candPartOnline = Boolean(candCoupleCtx.activeCouple.partnerProfile?.isOnline);
    if (!candReqOnline || !candPartOnline) {
      continue;
    }

    const candInMatch = await isCoupleCurrentlyInActiveMatch(
      candidate.requesterUid,
      candidate.partnerUid
    );
    if (candInMatch.inMatch) {
      continue;
    }

    let roomCode = generateRandomCode(6);
    for (let i = 0; i < 6; i++) {
      const existing = await db.select().from(rooms).where(eq(rooms.roomCode, roomCode));
      if (existing.length === 0) break;
      roomCode = generateRandomCode(6);
    }

    const team1Members = [
      {
        uid: candidate.requesterUid,
        username: candidate.requesterUsername,
        avatar: candidate.requesterAvatar,
      },
      {
        uid: candidate.partnerUid,
        username: candidate.partnerUsername,
        avatar: candidate.partnerAvatar,
      },
    ];

    const team2Members = [
      {
        uid: myEntry.requesterUid,
        username: myEntry.requesterUsername,
        avatar: myEntry.requesterAvatar,
      },
      {
        uid: myEntry.partnerUid,
        username: myEntry.partnerUsername,
        avatar: myEntry.partnerAvatar,
      },
    ];

    const players: RoomParticipantPayload[] = [
      ...team1Members.map((m) => ({
        ...m,
        coupleId: candidate.coupleId,
        coupleName: candidate.coupleName,
        teamSlot: 1 as const,
        ready: true,
        online: true,
      })),
      ...team2Members.map((m) => ({
        ...m,
        coupleId: myEntry.coupleId,
        coupleName: myEntry.coupleName,
        teamSlot: 2 as const,
        ready: true,
        online: true,
      })),
    ];

    const teams: RoomCoupleTeamPayload[] = [
      {
        teamSlot: 1,
        coupleId: candidate.coupleId,
        coupleName: candidate.coupleName,
        coupleTrophies: candidate.coupleTrophies || 0,
        score: 0,
        bothJoined: true,
        bothReady: true,
        members: team1Members.map((m) => ({ ...m, joined: true, ready: true, online: true })),
      },
      {
        teamSlot: 2,
        coupleId: myEntry.coupleId,
        coupleName: myEntry.coupleName,
        coupleTrophies: myEntry.coupleTrophies || 0,
        score: 0,
        bothJoined: true,
        bothReady: true,
        members: team2Members.map((m) => ({ ...m, joined: true, ready: true, online: true })),
      },
    ];

    const initialGameState = buildInitialMatchGameState({
      gameId: myEntry.gameId,
      mode: '2v2',
      hostUid: candidate.requesterUid,
      players,
      teams,
      settings: {
        matchmaking: '2v2_couple_queue',
        format: 'Standard Match (Best of 3)',
        trophyDiff,
      },
    });

    const systemChat = [
      {
        id: `mm-${Date.now()}`,
        sender: 'Matchmaking',
        text: `2v2 Trophy Match Found! Team 1 (${candidate.coupleName} · ${candidate.coupleTrophies || 0} Trophies) vs Team 2 (${myEntry.coupleName} · ${myEntry.coupleTrophies || 0} Trophies).`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ];

    await db.insert(rooms).values({
      roomCode,
      gameId: myEntry.gameId,
      mode: '2v2',
      visibility: 'private',
      joinPolicy: 'immediate',
      maxPlayers: 4,
      hostUid: candidate.requesterUid,
      hostName: candidate.requesterUsername,
      hostAvatar: candidate.requesterAvatar,
      status: 'playing',
      settingsJson: JSON.stringify({
        matchmaking: '2v2_couple_queue',
        format: 'Standard Match (Best of 3)',
        trophyDiff,
      }),
      playersJson: JSON.stringify(players),
      teamsJson: JSON.stringify(teams),
      pendingRequestsJson: JSON.stringify([]),
      invitedUidsJson: JSON.stringify([]),
      gameStateJson: JSON.stringify(initialGameState),
      chatJson: JSON.stringify(systemChat),
      voiceParticipantsJson: JSON.stringify([]),
    });

    const now = new Date();
    await db
      .update(matchmakingQueue)
      .set({
        status: 'match_found',
        matchedRoomCode: roomCode,
        opponentCoupleId: myEntry.coupleId,
        opponentCoupleName: `${myEntry.coupleName} (${myEntry.coupleTrophies || 0} 🏆)`,
        opponentProfilesJson: JSON.stringify(team2Members),
        updatedAt: now,
      })
      .where(eq(matchmakingQueue.id, candidate.id));

    const updatedMy = await db
      .update(matchmakingQueue)
      .set({
        status: 'match_found',
        matchedRoomCode: roomCode,
        opponentCoupleId: candidate.coupleId,
        opponentCoupleName: `${candidate.coupleName} (${candidate.coupleTrophies || 0} 🏆)`,
        opponentProfilesJson: JSON.stringify(team1Members),
        updatedAt: now,
      })
      .where(eq(matchmakingQueue.id, myEntry.id))
      .returning();

    return updatedMy[0];
  }

  return null;
}

export async function enqueueMatchmaking(input: {
  actorUid: string;
  queueMode: '1v1' | '2v2';
  gameId: string;
  requireTeamReady?: boolean;
}) {
  try {
    if (input.queueMode !== '2v2') {
      throw new Error(
        'Automatic couple matchmaking is exclusive to 2v2 Couple Mode. For 1v1 matches, invite a player by username, create a 1v1 room, or join a 1v1 group.'
      );
    }

    const gameDef = MULTIPLAYER_GAMES.find((g) => g.id === input.gameId);
    if (!gameDef || !gameDef.supports2v2) {
      throw new Error(
        'Selected game is a 1v1 duel and does not support 2v2 Automatic Couple Matchmaking. Please choose a 2v2 Couple Mode game.'
      );
    }

    await updateUserPresenceHeartbeat({
      uid: input.actorUid,
      presenceStatus: 'in_queue',
    });

    await expireStaleMatchmakingEntries();

    const coupleCtx = await getCoupleContextForUser(input.actorUid);
    if (!coupleCtx.activeCouple || coupleCtx.activeCouple.status !== 'active') {
      throw new Error(
        'Only actively paired couples with two registered accounts can enter 2v2 automatic couple matchmaking.'
      );
    }

    const c = coupleCtx.activeCouple;
    const reqProfile = c.requesterProfile;
    const partProfile = c.partnerProfile;

    if (!reqProfile || !partProfile) {
      throw new Error(
        'Both partners must have registered individual accounts to enter multiplayer matchmaking.'
      );
    }

    const actorIsRequester = c.requesterUid === input.actorUid;
    const actorProfile = actorIsRequester ? reqProfile : partProfile;
    const otherPartnerProfile = actorIsRequester ? partProfile : reqProfile;

    if (!otherPartnerProfile.isOnline) {
      throw new Error(
        `Both partners must be online and available to enter ${input.queueMode.toUpperCase()} matchmaking. Your paired partner (${otherPartnerProfile.username}) is currently offline.`
      );
    }

    if (input.requireTeamReady) {
      const teamLobby = await get2v2CoupleTeamLobby(input.actorUid, input.gameId);
      if (!teamLobby || teamLobby.partnerInviteStatus !== 'accepted') {
        throw new Error(
          'Your paired partner must accept the 2v2 Team Invitation before entering matchmaking.'
        );
      }
      if (!teamLobby.hostReady || !teamLobby.partnerReady) {
        throw new Error(
          'Both partners must click Ready in the 2v2 Team Lobby before Find Match unlocks.'
        );
      }
    }

    const activeMatchCheck = await isCoupleCurrentlyInActiveMatch(
      reqProfile.uid,
      partProfile.uid
    );
    if (activeMatchCheck.inMatch) {
      throw new Error(
        `Your couple is already playing an active match in Room #${activeMatchCheck.roomCode}. Finish or leave that match before entering matchmaking.`
      );
    }

    await db
      .update(matchmakingQueue)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(
        and(
          eq(matchmakingQueue.coupleId, c.id),
          eq(matchmakingQueue.status, 'searching')
        )
      );

    const inserted = await db
      .insert(matchmakingQueue)
      .values({
        queueMode: input.queueMode,
        gameId: input.gameId,
        coupleId: c.id,
        coupleName: c.coupleName || `${reqProfile.username} & ${partProfile.username}`,
        coupleTrophies: c.coupleTrophies || 0,
        requesterUid: actorProfile.uid,
        requesterUsername: actorProfile.username,
        requesterAvatar: actorProfile.avatar,
        partnerUid: otherPartnerProfile.uid,
        partnerUsername: otherPartnerProfile.username,
        partnerAvatar: otherPartnerProfile.avatar,
        status: 'searching',
        heartbeatAt: new Date(),
      })
      .returning();

    const entry = inserted[0];

    await tryMatch2v2Couples(entry.id);

    return await getMatchmakingStateForUser(input.actorUid);
  } catch (error) {
    console.error('Database enqueueMatchmaking failed:', error);
    const msg =
      error instanceof Error ? error.message : 'Failed to enter matchmaking queue.';
    throw new Error(msg, { cause: error });
  }
}

export async function cancelMatchmaking(input: {
  actorUid: string;
  queueId?: number;
}) {
  try {
    const coupleCtx = await getCoupleContextForUser(input.actorUid);
    if (coupleCtx.activeCouple) {
      await db
        .update(matchmakingQueue)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(
          and(
            eq(matchmakingQueue.coupleId, coupleCtx.activeCouple.id),
            or(
              eq(matchmakingQueue.status, 'searching'),
              eq(matchmakingQueue.status, 'match_found')
            )
          )
        );
    }

    await updateUserPresenceHeartbeat({
      uid: input.actorUid,
      presenceStatus: 'online',
    });

    return await getMatchmakingStateForUser(input.actorUid);
  } catch (error) {
    console.error('Database cancelMatchmaking failed:', error);
    throw new Error('Failed to cancel matchmaking.', { cause: error });
  }
}

export async function acknowledgeMatchStarting(input: {
  actorUid: string;
  queueId: number;
}) {
  try {
    const rows = await db
      .select()
      .from(matchmakingQueue)
      .where(eq(matchmakingQueue.id, input.queueId));
    if (!rows.length) {
      throw new Error('Matchmaking entry not found.');
    }
    const updated = await db
      .update(matchmakingQueue)
      .set({ status: 'match_starting', updatedAt: new Date() })
      .where(eq(matchmakingQueue.id, input.queueId))
      .returning();

    if (updated[0]?.matchedRoomCode) {
      await updateUserPresenceHeartbeat({
        uid: input.actorUid,
        presenceStatus: 'in_match',
        activeRoomCode: updated[0].matchedRoomCode,
      });
    }

    return await getMatchmakingStateForUser(input.actorUid);
  } catch (error) {
    console.error('Database acknowledgeMatchStarting failed:', error);
    throw new Error('Failed to transition match status.', { cause: error });
  }
}

/* ============================================================================
   USERNAME-BASED 1V1 PLAYER INVITATIONS & 2V2 COUPLE INVITATIONS
   ============================================================================ */

export async function searchUsersAndCouplesForInvite(input: {
  actorUid: string;
  query: string;
  inviteType: '1v1' | '2v2';
}) {
  try {
    await expireStaleGameInvitations();
    const cleanQuery = (input.query || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();

    const allUsers = await db.select().from(users).orderBy(desc(users.lastSeenAt));
    // Only include registered accounts that have completed unique arcade username setup
    const sanitizedUsers = allUsers
      .map((row) => sanitizeUserRow(row, { isOwner: row.uid === input.actorUid }))
      .filter((u) => u.usernameSetupCompleted && u.username.trim().length >= 3);
    const userMap = new Map(sanitizedUsers.map((u) => [u.uid, u]));

    const activeCouples = await db
      .select()
      .from(couplePairings)
      .where(eq(couplePairings.status, 'active'))
      .orderBy(desc(couplePairings.coupleTrophies));

    const coupleByUserUid = new Map<string, typeof couplePairings.$inferSelect>();
    for (const c of activeCouples) {
      coupleByUserUid.set(c.requesterUid, c);
      if (c.partnerUid) coupleByUserUid.set(c.partnerUid, c);
    }

    const actorCouple = coupleByUserUid.get(input.actorUid);
    const actorPartnerUid = actorCouple
      ? actorCouple.requesterUid === input.actorUid
        ? actorCouple.partnerUid
        : actorCouple.requesterUid
      : '';

    // Check pending invitations sent by this actor or actor's couple to prevent duplicates
    const pendingInvites = await db
      .select()
      .from(gameInvitations)
      .where(eq(gameInvitations.status, 'pending'));

    const pending1v1ByTargetUid = new Map<string, typeof gameInvitations.$inferSelect>();
    const pending2v2ByTargetCoupleId = new Map<number, typeof gameInvitations.$inferSelect>();
    for (const inv of pendingInvites) {
      if (inv.inviteType === '1v1' && inv.senderUid === input.actorUid) {
        pending1v1ByTargetUid.set(inv.targetUid, inv);
      }
      if (
        inv.inviteType === '2v2' &&
        (inv.senderUid === input.actorUid ||
          (actorCouple && inv.senderCoupleId === actorCouple.id))
      ) {
        pending2v2ByTargetCoupleId.set(inv.targetCoupleId, inv);
      }
    }

    const meUser = userMap.get(input.actorUid);
    const selfMatched = Boolean(
      cleanQuery &&
        meUser &&
        meUser.username.toLowerCase().includes(cleanQuery)
    );

    if (input.inviteType === '1v1') {
      const matchedPlayers = sanitizedUsers
        .filter((u) => {
          if (u.uid === input.actorUid) return false;
          if (!cleanQuery) return true;
          // Strictly search the user's unique arcade username (case-insensitive partial match), never email or Google display name
          return u.username.toLowerCase().includes(cleanQuery);
        })
        .sort((a, b) => {
          const aLower = a.username.toLowerCase();
          const bLower = b.username.toLowerCase();
          if (cleanQuery) {
            const aExact = aLower === cleanQuery ? 1 : 0;
            const bExact = bLower === cleanQuery ? 1 : 0;
            if (bExact !== aExact) return bExact - aExact;
            const aStarts = aLower.startsWith(cleanQuery) ? 1 : 0;
            const bStarts = bLower.startsWith(cleanQuery) ? 1 : 0;
            if (bStarts !== aStarts) return bStarts - aStarts;
          }
          const aPartner = a.uid === actorPartnerUid ? 1 : 0;
          const bPartner = b.uid === actorPartnerUid ? 1 : 0;
          if (bPartner !== aPartner) return bPartner - aPartner;
          const aOnline = a.isOnline ? 1 : 0;
          const bOnline = b.isOnline ? 1 : 0;
          if (bOnline !== aOnline) return bOnline - aOnline;
          return aLower.localeCompare(bLower);
        })
        .slice(0, 20)
        .map((u) => {
          const c = coupleByUserUid.get(u.uid);
          const pendingInv = pending1v1ByTargetUid.get(u.uid);
          return {
            uid: u.uid,
            username: u.username,
            avatar: u.avatar,
            equippedSkin: u.equippedSkin || 'skin-classic-notebook',
            level: u.level,
            isOnline: u.isOnline,
            presenceStatus: u.presenceStatus || (u.isOnline ? 'online' : 'offline'),
            isPairedPartner: u.uid === actorPartnerUid,
            hasActiveCouple: Boolean(c),
            coupleName: c?.coupleName || '',
            coupleTrophies: c?.coupleTrophies || 0,
            alreadyInvited: Boolean(pendingInv),
            pendingRoomCode: pendingInv?.roomCode || '',
          };
        });

      return {
        players: matchedPlayers,
        couples: [],
        selfMatchedUsername: selfMatched && meUser ? meUser.username : null,
      };
    }

    const matchedCouples = activeCouples
      .filter((c) => {
        if (actorCouple && c.id === actorCouple.id) return false;
        const pA = userMap.get(c.requesterUid);
        const pB = c.partnerUid ? userMap.get(c.partnerUid) : null;
        if (!pA || !pB) return false;
        if (!cleanQuery) return true;
        return (
          c.coupleName.toLowerCase().includes(cleanQuery) ||
          pA.username.toLowerCase().includes(cleanQuery) ||
          pB.username.toLowerCase().includes(cleanQuery)
        );
      })
      .slice(0, 20)
      .map((c) => {
        const pA = userMap.get(c.requesterUid)!;
        const pB = userMap.get(c.partnerUid)!;
        const pendingInv = pending2v2ByTargetCoupleId.get(c.id);
        return {
          coupleId: c.id,
          coupleName: c.coupleName || `${pA.username} & ${pB.username}`,
          coupleTitle: c.coupleTitle || 'Newborn Duo',
          equippedCoupleSkin: c.equippedCoupleSkin || 'skin-classic-notebook',
          coupleTrophies: c.coupleTrophies || 0,
          bothOnline: Boolean(pA.isOnline && pB.isOnline),
          alreadyInvited: Boolean(pendingInv),
          pendingRoomCode: pendingInv?.roomCode || '',
          partnerA: { uid: pA.uid, username: pA.username, avatar: pA.avatar, isOnline: pA.isOnline },
          partnerB: { uid: pB.uid, username: pB.username, avatar: pB.avatar, isOnline: pB.isOnline },
        };
      });

    return {
      players: [],
      couples: matchedCouples,
      selfMatchedUsername: selfMatched && meUser ? meUser.username : null,
    };
  } catch (error) {
    console.error('Database searchUsersAndCouplesForInvite failed:', error);
    throw new Error('Failed to search usernames.', { cause: error });
  }
}

export async function sendGameInvitationByUsername(input: {
  senderUid: string;
  inviteType: '1v1' | '2v2';
  targetUsername?: string;
  targetCoupleId?: number;
  gameId: string;
  settings?: Record<string, unknown>;
}) {
  try {
    await expireStaleGameInvitations();
    const senderRows = await db.select().from(users).where(eq(users.uid, input.senderUid));
    if (!senderRows.length) {
      throw new Error('Sender account not found.');
    }
    const sender = sanitizeUserRow(senderRows[0]);
    const senderCoupleCtx = await getCoupleContextForUser(sender.uid);

    if (!senderCoupleCtx.activeCouple || senderCoupleCtx.activeCouple.status !== 'active') {
      throw new Error(
        `Couple pairing is mandatory before sending a ${input.inviteType.toUpperCase()} invitation. Pair with your partner first in Profile & Couple.`
      );
    }

    const senderCouple = senderCoupleCtx.activeCouple;

    if (input.inviteType === '1v1') {
      // Strictly enforce Partner-Only 1v1: A player can only challenge their own actively paired partner
      const pairedPartnerUid =
        senderCouple.requesterUid === sender.uid
          ? senderCouple.partnerUid
          : senderCouple.requesterUid;

      if (!pairedPartnerUid) {
        throw new Error(
          'Your couple pairing does not have a registered partner account yet. Complete couple pairing first.'
        );
      }

      const partnerRows = await db
        .select()
        .from(users)
        .where(eq(users.uid, pairedPartnerUid));
      if (!partnerRows.length) {
        throw new Error('Your paired partner account was not found.');
      }
      const partnerUser = sanitizeUserRow(partnerRows[0]);

      const cleanTargetName = (input.targetUsername || '')
        .trim()
        .replace(/^@+/, '')
        .toLowerCase();

      // If a targetUsername was supplied, verify it matches the paired partner and never another couple's member
      if (
        cleanTargetName &&
        cleanTargetName !== partnerUser.username.trim().toLowerCase()
      ) {
        throw new Error(
          `1v1 mode is restricted exclusively to your paired partner (@${partnerUser.username}). You cannot challenge another couple's member.`
        );
      }

      // Cancel any stale pending 1v1 invitations from this sender to their partner
      const existingPending = await db
        .select()
        .from(gameInvitations)
        .where(
          and(
            eq(gameInvitations.senderUid, sender.uid),
            eq(gameInvitations.targetUid, partnerUser.uid),
            eq(gameInvitations.inviteType, '1v1'),
            eq(gameInvitations.status, 'pending')
          )
        );
      if (existingPending.length > 0 && existingPending[0].gameId === input.gameId) {
        const existingRoom = await getRoomByCode(existingPending[0].roomCode);
        if (existingRoom && existingRoom.status === 'lobby') {
          if (input.settings && Object.keys(input.settings).length > 0) {
            const prevSettings = JSON.parse(existingRoom.settingsJson || '{}');
            await db
              .update(rooms)
              .set({
                settingsJson: JSON.stringify({ ...prevSettings, ...input.settings }),
                updatedAt: new Date(),
              })
              .where(eq(rooms.roomCode, existingRoom.roomCode));
          }
          const updatedRoom = await getRoomByCode(existingPending[0].roomCode);
          return { invitation: existingPending[0], room: updatedRoom };
        }
      }
      for (const oldInv of existingPending) {
        await db
          .update(gameInvitations)
          .set({ status: 'cancelled', updatedAt: new Date() })
          .where(eq(gameInvitations.id, oldInv.id));
      }

      // Create a private 1v1 room reserved strictly for the two paired partners
      const room = await createValidatedMultiplayerRoom({
        hostUid: sender.uid,
        gameId: input.gameId,
        mode: '1v1',
        visibility: 'private',
        joinPolicy: 'immediate',
        invitedUids: [sender.uid, partnerUser.uid],
        settings: {
          ...(input.settings || {}),
          inviteMode: 'partner_1v1',
          invitedUid: partnerUser.uid,
          invitedUsername: partnerUser.username,
        },
        includePairedPartner: false,
        internalAllow1v1: true,
      });

      const inserted = await db
        .insert(gameInvitations)
        .values({
          inviteType: '1v1',
          senderUid: sender.uid,
          senderUsername: sender.username,
          senderAvatar: sender.avatar,
          senderEquippedSkin: sender.equippedSkin || 'skin-classic-notebook',
          senderCustomPhotoUrl: sender.customPhotoUrl || '',
          senderCoupleId: senderCouple.id,
          senderCoupleName: senderCouple.coupleName,
          targetUid: partnerUser.uid,
          targetUsername: partnerUser.username,
          targetCoupleId: senderCouple.id,
          targetCoupleName: senderCouple.coupleName,
          gameId: input.gameId,
          roomCode: room.roomCode,
          status: 'pending',
          metadataJson: JSON.stringify({
            ...(input.settings || {}),
            roomCode: room.roomCode,
            gameId: input.gameId,
          }),
        })
        .returning();

      const hydratedRoom = await getRoomByCode(room.roomCode);
      return { invitation: inserted[0], room: hydratedRoom || room };
    }

    // 2v2 Couple Invitation: find target couple by targetCoupleId or by partner username/couple name
    const activeCouples = await db
      .select()
      .from(couplePairings)
      .where(eq(couplePairings.status, 'active'));

    const allUsers = await db.select().from(users);
    const userByUid = new Map(allUsers.map((u) => [u.uid, u]));

    let targetCouple = input.targetCoupleId
      ? activeCouples.find((c) => c.id === input.targetCoupleId)
      : undefined;

    if (!targetCouple && input.targetUsername) {
      const q = input.targetUsername.trim().replace(/^@+/, '').toLowerCase();
      targetCouple = activeCouples.find((c) => {
        const pA = userByUid.get(c.requesterUid);
        const pB = userByUid.get(c.partnerUid);
        return (
          c.coupleName.trim().toLowerCase() === q ||
          pA?.username.trim().toLowerCase() === q ||
          pB?.username.trim().toLowerCase() === q
        );
      });
    }

    if (!targetCouple) {
      throw new Error('Target active couple not found. Search by couple name or partner username.');
    }
    if (targetCouple.id === senderCouple.id) {
      throw new Error('You cannot send a 2v2 couple challenge to your own couple.');
    }

    // Prevent duplicate pending 2v2 invitations between the same couples
    const existingPending2v2 = await db
      .select()
      .from(gameInvitations)
      .where(
        and(
          eq(gameInvitations.senderCoupleId, senderCouple.id),
          eq(gameInvitations.targetCoupleId, targetCouple.id),
          eq(gameInvitations.status, 'pending')
        )
      );
    if (existingPending2v2.length > 0) {
      throw new Error(
        `Your couple already has a pending 2v2 invitation sent to ${targetCouple.coupleName} (Room #${existingPending2v2[0].roomCode}).`
      );
    }

    const targetPartnerA = userByUid.get(targetCouple.requesterUid);
    const targetPartnerB = userByUid.get(targetCouple.partnerUid);
    if (!targetPartnerA || !targetPartnerB) {
      throw new Error('Target couple must have two registered accounts.');
    }

    // Create 2v2 room with Sender Couple seated on Team 1
    const room = await createValidatedMultiplayerRoom({
      hostUid: sender.uid,
      gameId: input.gameId,
      mode: '2v2',
      visibility: 'private',
      joinPolicy: 'immediate',
      invitedUids: [sender.uid, targetPartnerA.uid, targetPartnerB.uid],
      settings: {
        ...(input.settings || {}),
        inviteMode: 'couple_2v2',
        invitedCoupleId: targetCouple.id,
        invitedCoupleName: targetCouple.coupleName,
      },
      includePairedPartner: true,
    });

    const inserted = await db
      .insert(gameInvitations)
      .values({
        inviteType: '2v2',
        senderUid: sender.uid,
        senderUsername: sender.username,
        senderAvatar: sender.avatar,
        senderEquippedSkin: sender.equippedSkin || 'skin-classic-notebook',
        senderCustomPhotoUrl: sender.customPhotoUrl || '',
        senderCoupleId: senderCouple.id,
        senderCoupleName: senderCouple.coupleName,
        targetUid: targetPartnerA.uid,
        targetUsername: `${targetPartnerA.username} & ${targetPartnerB.username}`,
        targetCoupleId: targetCouple.id,
        targetCoupleName: targetCouple.coupleName,
        gameId: input.gameId,
        roomCode: room.roomCode,
        status: 'pending',
      })
      .returning();

    const hydratedRoom = await getRoomByCode(room.roomCode);
    return { invitation: inserted[0], room: hydratedRoom || room };
  } catch (error) {
    console.error('Database sendGameInvitationByUsername failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to send invitation.';
    throw new Error(msg, { cause: error });
  }
}

export async function cancelGameInvitation(input: {
  actorUid: string;
  invitationId: number;
}) {
  try {
    const rows = await db
      .select()
      .from(gameInvitations)
      .where(eq(gameInvitations.id, input.invitationId));
    if (!rows.length) {
      throw new Error('Invitation not found.');
    }
    const inv = rows[0];
    if (inv.senderUid !== input.actorUid) {
      throw new Error('Only the player who sent the challenge can cancel it.');
    }
    if (inv.status !== 'pending') {
      return { invitation: inv };
    }

    const cancelled = await db
      .update(gameInvitations)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(eq(gameInvitations.id, inv.id))
      .returning();

    if (inv.roomCode && inv.inviteType === '1v1') {
      await db
        .update(rooms)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(eq(rooms.roomCode, inv.roomCode));
    }

    return { invitation: cancelled[0] };
  } catch (error) {
    console.error('Database cancelGameInvitation failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to cancel invitation.';
    throw new Error(msg, { cause: error });
  }
}

export async function respondToGameInvitation(input: {
  actorUid: string;
  invitationId: number;
  accept: boolean;
}) {
  try {
    const rows = await db
      .select()
      .from(gameInvitations)
      .where(eq(gameInvitations.id, input.invitationId));
    if (!rows.length) {
      throw new Error('Invitation not found.');
    }
    const inv = rows[0];

    // Gracefully handle duplicate accept clicks on an already-accepted invitation
    if (inv.status === 'accepted' && input.accept && inv.roomCode) {
      const existingRoom = await getRoomByCode(inv.roomCode);
      if (existingRoom) {
        return { invitation: inv, room: existingRoom };
      }
    }

    if (inv.status !== 'pending') {
      throw new Error(`This invitation has already been ${inv.status}.`);
    }

    // Backend validation for 1v1 invitation acceptance: only the paired partner can accept
    if (inv.inviteType === '1v1' && inv.targetUid !== input.actorUid) {
      throw new Error('Only your paired partner can respond to this 1v1 challenge.');
    }

    if (inv.inviteType === '2v2_partner_team') {
      const teamLobby = await respondPartnerTo2v2Team({
        actorUid: input.actorUid,
        accept: input.accept,
        gameId: inv.gameId,
      });
      const updatedRows = await db
        .select()
        .from(gameInvitations)
        .where(eq(gameInvitations.id, inv.id));
      return {
        invitation: updatedRows[0] || { ...inv, status: input.accept ? 'accepted' : 'declined' },
        room: null,
        teamLobby,
      };
    }

    if (!input.accept) {
      const declined = await db
        .update(gameInvitations)
        .set({ status: 'declined', updatedAt: new Date() })
        .where(eq(gameInvitations.id, inv.id))
        .returning();
      if (inv.roomCode && inv.inviteType === '1v1') {
        await db
          .update(rooms)
          .set({ status: 'expired', updatedAt: new Date() })
          .where(eq(rooms.roomCode, inv.roomCode));
      }
      return { invitation: declined[0], room: null };
    }

    // Accept: join the actor (and their paired partner if 2v2) into the invitation room
    const joinedRoom = await joinValidatedMultiplayerRoom({
      actorUid: input.actorUid,
      roomCode: inv.roomCode,
      includePairedPartner: inv.inviteType === '2v2',
      viaDirectCodeOrInvite: true,
    });

    const accepted = await db
      .update(gameInvitations)
      .set({ status: 'accepted', updatedAt: new Date() })
      .where(eq(gameInvitations.id, inv.id))
      .returning();

    // For Party Room partner invitations, keep the room in 'lobby' status until the Party Host starts the game with >= 3 couples
    if (inv.inviteType === 'party' || joinedRoom.mode === 'party') {
      const hydratedPartyRoom = await getRoomByCode(inv.roomCode);
      return {
        invitation: accepted[0],
        room: hydratedPartyRoom || joinedRoom,
      };
    }

    // For 1v1 and 2v2 challenges, initialize authoritative game state and transition room to 'playing'
    const existingState = (() => {
      try {
        return JSON.parse(joinedRoom.gameStateJson || '{}');
      } catch {
        return {};
      }
    })();
    const roomSettings = (() => {
      try {
        return JSON.parse(joinedRoom.settingsJson || '{}');
      } catch {
        return {};
      }
    })();
    const joinedPlayers: RoomParticipantPayload[] = (() => {
      try {
        return JSON.parse(joinedRoom.playersJson || '[]');
      } catch {
        return [];
      }
    })();
    const joinedTeams: RoomCoupleTeamPayload[] = (() => {
      try {
        return JSON.parse(joinedRoom.teamsJson || '[]');
      } catch {
        return [];
      }
    })();

    const initializedState = buildInitialMatchGameState({
      gameId: joinedRoom.gameId,
      mode: joinedRoom.mode === '2v2' ? '2v2' : '1v1',
      hostUid: joinedRoom.hostUid,
      players: joinedPlayers,
      teams: joinedTeams,
      settings: roomSettings,
      existingState,
    });

    await db
      .update(rooms)
      .set({
        status: 'playing',
        gameStateJson: JSON.stringify(initializedState),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, inv.roomCode));

    const hydratedPlayingRoom = await getRoomByCode(inv.roomCode);

    return {
      invitation: accepted[0],
      room: hydratedPlayingRoom || joinedRoom,
    };
  } catch (error) {
    console.error('Database respondToGameInvitation failed:', error);
    const msg = error instanceof Error ? error.message : 'Failed to respond to invitation.';
    throw new Error(msg, { cause: error });
  }
}

/* ============================================================================
   UNIVERSAL MAILBOX SYSTEM (ALL 7 INCOMING REQUEST TYPES + FILTERS + ACTIONS)
   ============================================================================ */

export type MailboxFilterCategory =
  | 'all'
  | 'unread'
  | 'game_invitations'
  | 'couple_requests'
  | 'room_invitations';

export interface EnrichedMailboxItem {
  id: number;
  inviteType:
    | '1v1'
    | '2v2'
    | '2v2_partner_team'
    | '2v2_room'
    | 'party'
    | 'room_invite'
    | 'couple_request'
    | 'other';
  inviteCode: string;
  categoryLabel: string;
  filterGroup: 'game_invitations' | 'couple_requests' | 'room_invitations' | 'other';
  mailboxFilter: 'game_invitations' | 'couple_requests' | 'room_invitations' | 'other';
  senderUid: string;
  senderUsername: string;
  senderAvatar: string;
  senderEquippedSkin: string;
  senderCustomPhotoUrl: string;
  senderCoupleId: number;
  senderCoupleName: string;
  targetUid: string;
  targetUsername: string;
  targetCoupleId: number;
  targetCoupleName: string;
  gameId: string;
  gameTitle: string;
  roomCode: string;
  roomMode: string;
  roomVisibility: string;
  hostUsername: string;
  hostCoupleName: string;
  currentParticipants: number;
  maxParticipants: number;
  currentCouples: number;
  maxCouples: number;
  availableSlots: number;
  pairingCode: string;
  message: string;
  status: 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled';
  isRead: boolean;
  isDismissed: boolean;
  isIncoming: boolean;
  metadata: Record<string, unknown>;
  roomSummary: {
    roomCode: string;
    gameId: string;
    mode: string;
    visibility: string;
    hostName: string;
    status: string;
    playerCount: number;
    maxPlayers: number;
    coupleCount: number;
    availableSlots: number;
  } | null;
  expiresAt: string;
  updatedAt: string;
  createdAt: string;
}

export async function getMailboxForUser(actorUid: string): Promise<{
  items: EnrichedMailboxItem[];
  unreadCount: number;
}> {
  if (!actorUid) {
    return { items: [], unreadCount: 0 };
  }

  await expireStaleGameInvitations();

  const allUsers = await db.select().from(users);
  const userByUid = new Map(allUsers.map((u) => [u.uid, sanitizeUserRow(u)]));
  const actorUser = userByUid.get(actorUid);
  const coupleCtx = await getCoupleContextForUser(actorUid);
  const activeCoupleId = coupleCtx.activeCouple?.id || 0;

  // Synchronize any pending incoming couple_pairings rows into gameInvitations ('couple_request')
  const allPairings = await db.select().from(couplePairings);
  const allInvitesRaw = await db
    .select()
    .from(gameInvitations)
    .orderBy(desc(gameInvitations.createdAt));

  for (const p of allPairings) {
    if (
      p.partnerUid === actorUid &&
      (p.status === 'pending_partner' || p.status === 'pending_requester_confirm')
    ) {
      const existingReq = allInvitesRaw.find(
        (inv) =>
          inv.inviteType === 'couple_request' &&
          inv.roomCode === p.pairingCode &&
          inv.targetUid === actorUid
      );
      if (!existingReq) {
        const senderProfile = userByUid.get(p.requesterUid);
        if (senderProfile) {
          await db.insert(gameInvitations).values({
            inviteType: 'couple_request',
            senderUid: senderProfile.uid,
            senderUsername: senderProfile.username,
            senderAvatar: senderProfile.avatar,
            senderEquippedSkin: senderProfile.equippedSkin || 'skin-classic-notebook',
            senderCustomPhotoUrl: senderProfile.customPhotoUrl || '',
            senderCoupleId: p.id,
            senderCoupleName: p.coupleName || `${senderProfile.username} & ${actorUser?.username || 'You'}`,
            targetUid: actorUid,
            targetUsername: actorUser?.username || 'Partner',
            targetCoupleId: p.id,
            targetCoupleName: p.coupleName || '',
            gameId: 'couple-pairing',
            roomCode: p.pairingCode,
            status: 'pending',
            isRead: false,
            isDismissed: false,
            metadataJson: JSON.stringify({
              pairingCode: p.pairingCode,
              pairingId: p.id,
            }),
          });
        }
      }
    }
  }

  const refreshedInvites = await db
    .select()
    .from(gameInvitations)
    .orderBy(desc(gameInvitations.createdAt))
    .limit(100);

  const allRooms = await db.select().from(rooms);
  const roomByCode = new Map(allRooms.map((r) => [r.roomCode, r]));

  const relevantInvites = refreshedInvites.filter((inv) => {
    if (inv.isDismissed) return false;
    // Outgoing invites sent by this user
    if (inv.senderUid === actorUid) {
      return true;
    }
    // Incoming target is either directly this user OR this user's active couple
    if (inv.targetUid === actorUid && inv.senderUid !== actorUid) {
      return true;
    }
    if (
      activeCoupleId > 0 &&
      inv.targetCoupleId === activeCoupleId &&
      inv.senderUid !== actorUid &&
      (inv.inviteType === '2v2' ||
        inv.inviteType === '2v2_room' ||
        inv.inviteType === 'party' ||
        inv.inviteType === 'room_invite')
    ) {
      return true;
    }
    return false;
  });

  const enrichedItems: EnrichedMailboxItem[] = relevantInvites.map((inv) => {
    const senderProfile = userByUid.get(inv.senderUid);
    const roomRow = inv.roomCode ? roomByCode.get(inv.roomCode) : undefined;
    const gameDef = ALL_ARCADE_GAMES.find((g) => g.id === inv.gameId);

    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(inv.metadataJson || '{}');
    } catch {
      meta = {};
    }

    let playersList: RoomParticipantPayload[] = [];
    let teamsList: RoomCoupleTeamPayload[] = [];
    if (roomRow) {
      try {
        playersList = JSON.parse(roomRow.playersJson || '[]');
      } catch {
        playersList = [];
      }
      try {
        teamsList = JSON.parse(roomRow.teamsJson || '[]');
      } catch {
        teamsList = [];
      }
    }

    const rawType = inv.inviteType || '1v1';
    let categoryLabel = '1v1 Challenge Request';
    let filterGroup: EnrichedMailboxItem['filterGroup'] = 'game_invitations';

    if (rawType === '1v1') {
      categoryLabel = '1v1 Challenge Request';
      filterGroup = 'game_invitations';
    } else if (rawType === '2v2_partner_team') {
      categoryLabel = '2v2 Team Invitation';
      filterGroup = 'game_invitations';
    } else if (rawType === '2v2' || rawType === '2v2_room') {
      categoryLabel = '2v2 Room Invitation';
      filterGroup = 'room_invitations';
    } else if (rawType === 'party') {
      categoryLabel = 'Party Game Invitation';
      filterGroup = 'game_invitations';
    } else if (rawType === 'room_invite') {
      categoryLabel =
        roomRow?.visibility === 'private'
          ? 'Private Room Invitation'
          : 'Public Room Invitation';
      filterGroup = 'room_invitations';
    } else if (rawType === 'couple_request') {
      categoryLabel = 'Couple Pairing Request';
      filterGroup = 'couple_requests';
    } else {
      categoryLabel = String(meta.customTitle || 'Arcade Notification');
      filterGroup = 'other';
    }

    const roomMode =
      roomRow?.mode ||
      (rawType === 'party' ? 'party' : rawType.startsWith('2v2') ? '2v2' : '1v1');
    const maxParticipants =
      roomRow?.maxPlayers || (roomMode === 'party' ? 20 : roomMode === '2v2' ? 4 : 2);
    const currentParticipants = playersList.length || (roomMode === '2v2' ? 2 : 1);
    const maxCouples = roomMode === 'party' ? 10 : roomMode === '2v2' ? 2 : 1;
    const currentCouples =
      teamsList.length ||
      Math.max(1, new Set(playersList.map((p) => p.coupleId).filter(Boolean)).size);
    const availableSlots =
      roomMode === 'party'
        ? Math.max(0, maxCouples - currentCouples)
        : Math.max(0, maxParticipants - currentParticipants);

    // Check if the underlying room has expired while invitation was still marked pending
    let effectiveStatus = inv.status as EnrichedMailboxItem['status'];
    if (
      effectiveStatus === 'pending' &&
      roomRow &&
      (roomRow.status === 'expired' || roomRow.status === 'finished')
    ) {
      effectiveStatus = 'expired';
    }

    const isIncoming = inv.senderUid !== actorUid;
    const roomSummary = roomRow
      ? {
          roomCode: roomRow.roomCode,
          gameId: roomRow.gameId,
          mode: roomRow.mode,
          visibility: roomRow.visibility,
          hostName: roomRow.hostName,
          status: roomRow.status,
          playerCount: currentParticipants,
          maxPlayers: maxParticipants,
          coupleCount: currentCouples,
          availableSlots,
        }
      : null;

    const createdAtIso = inv.createdAt
      ? new Date(inv.createdAt).toISOString()
      : new Date().toISOString();

    return {
      id: inv.id,
      inviteCode: `INV-${inv.id}`,
      inviteType: (rawType as EnrichedMailboxItem['inviteType']) || '1v1',
      categoryLabel,
      filterGroup,
      mailboxFilter: filterGroup,
      senderUid: inv.senderUid,
      senderUsername: senderProfile?.username || inv.senderUsername,
      senderAvatar: senderProfile?.avatar || inv.senderAvatar || 'kitsune',
      senderEquippedSkin:
        senderProfile?.equippedSkin ||
        inv.senderEquippedSkin ||
        'skin-classic-notebook',
      senderCustomPhotoUrl:
        senderProfile?.customPhotoUrl || inv.senderCustomPhotoUrl || '',
      senderCoupleId: inv.senderCoupleId || 0,
      senderCoupleName:
        inv.senderCoupleName ||
        String(meta.hostCoupleName || '') ||
        `${senderProfile?.username || inv.senderUsername}'s Couple`,
      targetUid: inv.targetUid,
      targetUsername: inv.targetUsername,
      targetCoupleId: inv.targetCoupleId || 0,
      targetCoupleName: inv.targetCoupleName || '',
      gameId: inv.gameId,
      gameTitle:
        gameDef?.title ||
        String(meta.gameTitle || '') ||
        (rawType === 'couple_request' ? 'Couple Account Pairing' : inv.gameId),
      roomCode: inv.roomCode || '',
      roomMode,
      roomVisibility: roomRow?.visibility || String(meta.visibility || 'private'),
      hostUsername: roomRow?.hostName || senderProfile?.username || inv.senderUsername,
      hostCoupleName:
        inv.senderCoupleName ||
        teamsList[0]?.coupleName ||
        `${senderProfile?.username || inv.senderUsername}'s Couple`,
      currentParticipants,
      maxParticipants,
      currentCouples,
      maxCouples,
      availableSlots,
      pairingCode: String(
        meta.pairingCode || (rawType === 'couple_request' ? inv.roomCode : '')
      ),
      message: String(meta.message || ''),
      status: effectiveStatus,
      isRead: Boolean(inv.isRead),
      isDismissed: Boolean(inv.isDismissed),
      isIncoming,
      metadata: meta,
      roomSummary,
      expiresAt: createdAtIso,
      updatedAt: inv.updatedAt ? new Date(inv.updatedAt).toISOString() : createdAtIso,
      createdAt: createdAtIso,
    };
  });

  const unreadCount = enrichedItems.filter(
    (item) => item.isIncoming && !item.isRead
  ).length;

  return {
    items: enrichedItems,
    unreadCount,
  };
}

export async function sendCouplePairingRequestByUsername(input: {
  senderUid: string;
  targetUsername: string;
}) {
  await expireStaleGameInvitations();

  const senderCtx = await getCoupleContextForUser(input.senderUid);
  if (senderCtx.activeCouple) {
    throw new Error(
      'You already have an active couple pairing. Only one active pairing per user is allowed.'
    );
  }

  const allUsers = await db.select().from(users);
  const senderRow = allUsers.find((u) => u.uid === input.senderUid);
  if (!senderRow) {
    throw new Error('Authenticated user account not found.');
  }
  const sender = sanitizeUserRow(senderRow);
  if (!sender.customPhotoUrl) {
    const picRows = await db
      .select()
      .from(profilePictures)
      .where(eq(profilePictures.userUid, sender.uid));
    if (picRows[0]?.imageDataUrl) {
      sender.customPhotoUrl = picRows[0].imageDataUrl;
    }
  }

  const cleanTarget = (input.targetUsername || '').trim().replace(/^@+/, '').toLowerCase();
  if (!cleanTarget) {
    throw new Error('Please enter a registered username to send a Couple Pairing Request.');
  }

  const targetRow = allUsers.find(
    (u) => u.usernameSetupCompleted && u.username.trim().toLowerCase() === cleanTarget
  );
  if (!targetRow) {
    throw new Error(`No registered player found with username "@${cleanTarget}".`);
  }
  if (targetRow.uid === sender.uid) {
    throw new Error('You cannot send a Couple Pairing Request to your own account.');
  }

  const target = sanitizeUserRow(targetRow);
  const targetCtx = await getCoupleContextForUser(target.uid);
  if (targetCtx.activeCouple) {
    throw new Error(
      `@${target.username} is already in an active couple pairing with another player.`
    );
  }

  // Simultaneous / mutual request check: if target ALREADY sent a pending pairing request to sender,
  // resolve them into ONE active Couple Profile immediately instead of creating duplicate requests!
  const mutualIncomingPairings = await db
    .select()
    .from(couplePairings)
    .where(
      and(
        eq(couplePairings.requesterUid, target.uid),
        eq(couplePairings.partnerUid, sender.uid),
        or(
          eq(couplePairings.status, 'pending_partner'),
          eq(couplePairings.status, 'pending_requester_confirm')
        )
      )
    );

  if (mutualIncomingPairings.length > 0) {
    const mutualRow = mutualIncomingPairings[0];
    const activated = await activateCoupleRelationship({
      pairingRowId: mutualRow.id,
      requesterUid: target.uid,
      partnerUid: sender.uid,
    });
    return {
      invitation: null,
      pairingCode: activated.pairingCode,
      autoMatchedMutual: true,
      coupleContext: await getCoupleContextForUser(sender.uid),
    };
  }

  // Prevent duplicate pending couple pairing requests from sender to target
  const existingInvites = await db
    .select()
    .from(gameInvitations)
    .where(
      and(
        eq(gameInvitations.inviteType, 'couple_request'),
        eq(gameInvitations.senderUid, sender.uid),
        eq(gameInvitations.targetUid, target.uid),
        eq(gameInvitations.status, 'pending')
      )
    );
  if (existingInvites.length > 0) {
    throw new Error(`You already have a pending Couple Pairing Request sent to @${target.username}.`);
  }

  // Create a pending couple_pairings row tied to both users
  const pairingInvite = await createCouplePairingInvite(sender.uid);
  await db
    .update(couplePairings)
    .set({
      partnerUid: target.uid,
      updatedAt: new Date(),
    })
    .where(eq(couplePairings.id, pairingInvite.id));

  const inserted = await db
    .insert(gameInvitations)
    .values({
      inviteType: 'couple_request',
      senderUid: sender.uid,
      senderUsername: sender.username,
      senderAvatar: sender.avatar,
      senderEquippedSkin: sender.equippedSkin || 'skin-classic-notebook',
      senderCustomPhotoUrl: sender.customPhotoUrl || '',
      senderCoupleId: pairingInvite.id,
      senderCoupleName: `${sender.username} & ${target.username}`,
      targetUid: target.uid,
      targetUsername: target.username,
      targetCoupleId: pairingInvite.id,
      targetCoupleName: `${sender.username} & ${target.username}`,
      gameId: 'couple-pairing',
      roomCode: pairingInvite.pairingCode,
      status: 'pending',
      isRead: false,
      isDismissed: false,
      metadataJson: JSON.stringify({
        pairingCode: pairingInvite.pairingCode,
        pairingId: pairingInvite.id,
        message: `@${sender.username} invited you to become their official Paired Partner in Her Little Arcade!`,
      }),
    })
    .returning();

  return {
    invitation: inserted[0],
    pairingCode: pairingInvite.pairingCode,
    autoMatchedMutual: false,
    coupleContext: await getCoupleContextForUser(sender.uid),
  };
}

export async function sendDirectRoomOrPartyInvitation(input: {
  senderUid: string;
  roomCode: string;
  targetUsername?: string;
  targetCoupleId?: number;
  inviteCategory?: 'party' | '2v2_room' | 'room_invite';
}) {
  const cleanCode = (input.roomCode || '').trim().toUpperCase();
  const roomRow = await getRoomByCode(cleanCode);
  if (!roomRow || roomRow.status === 'expired' || roomRow.status === 'finished') {
    throw new Error('Room is no longer active or open for invitations.');
  }

  const allUsers = await db.select().from(users);
  const userByUid = new Map(allUsers.map((u) => [u.uid, sanitizeUserRow(u)]));
  const sender = userByUid.get(input.senderUid);
  if (!sender) {
    throw new Error('Sender profile not found.');
  }
  const senderCoupleCtx = await getCoupleContextForUser(sender.uid);
  const senderCouple = senderCoupleCtx.activeCouple;

  const activeCouples = await db
    .select()
    .from(couplePairings)
    .where(eq(couplePairings.status, 'active'));

  let targetUser: ReturnType<typeof sanitizeUserRow> | undefined;
  let targetCouple: typeof couplePairings.$inferSelect | undefined;

  if (input.targetCoupleId) {
    targetCouple = activeCouples.find((c) => c.id === input.targetCoupleId);
    if (targetCouple) {
      targetUser = userByUid.get(targetCouple.requesterUid);
    }
  }

  if (!targetUser && input.targetUsername) {
    const cleanQ = input.targetUsername.trim().replace(/^@+/, '').toLowerCase();
    targetUser = Array.from(userByUid.values()).find(
      (u) => u.username.trim().toLowerCase() === cleanQ
    );
    if (targetUser) {
      targetCouple = activeCouples.find(
        (c) => c.requesterUid === targetUser!.uid || c.partnerUid === targetUser!.uid
      );
    } else {
      targetCouple = activeCouples.find(
        (c) => c.coupleName.trim().toLowerCase() === cleanQ
      );
      if (targetCouple) {
        targetUser = userByUid.get(targetCouple.requesterUid);
      }
    }
  }

  if (!targetUser) {
    throw new Error('Could not find a registered player or couple matching that username.');
  }
  if (targetUser.uid === sender.uid) {
    throw new Error('You cannot send a room invitation to yourself.');
  }

  const resolvedInviteType =
    input.inviteCategory ||
    (roomRow.mode === 'party'
      ? 'party'
      : roomRow.mode === '2v2'
      ? '2v2_room'
      : 'room_invite');

  // Prevent duplicate pending invitation for the same room and target
  const existing = await db
    .select()
    .from(gameInvitations)
    .where(
      and(
        eq(gameInvitations.roomCode, roomRow.roomCode),
        eq(gameInvitations.targetUid, targetUser.uid),
        eq(gameInvitations.status, 'pending')
      )
    );
  if (existing.length > 0) {
    throw new Error(`An invitation for Room #${roomRow.roomCode} is already pending for @${targetUser.username}.`);
  }

  // Also add targetUid (and their partner if any) to room's invitedUidsJson so private rooms allow them in
  let invitedList: string[] = [];
  try {
    invitedList = JSON.parse(roomRow.invitedUidsJson || '[]');
  } catch {
    invitedList = [];
  }
  invitedList.push(targetUser.uid);
  if (targetCouple) {
    invitedList.push(targetCouple.requesterUid);
    if (targetCouple.partnerUid) invitedList.push(targetCouple.partnerUid);
  }
  await db
    .update(rooms)
    .set({
      invitedUidsJson: JSON.stringify(Array.from(new Set(invitedList))),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, roomRow.roomCode));

  const gameDef = ALL_ARCADE_GAMES.find((g) => g.id === roomRow.gameId);
  const inserted = await db
    .insert(gameInvitations)
    .values({
      inviteType: resolvedInviteType,
      senderUid: sender.uid,
      senderUsername: sender.username,
      senderAvatar: sender.avatar,
      senderEquippedSkin: sender.equippedSkin || 'skin-classic-notebook',
      senderCustomPhotoUrl: sender.customPhotoUrl || '',
      senderCoupleId: senderCouple?.id || 0,
      senderCoupleName: senderCouple?.coupleName || `${sender.username}'s Couple`,
      targetUid: targetUser.uid,
      targetUsername: targetUser.username,
      targetCoupleId: targetCouple?.id || 0,
      targetCoupleName: targetCouple?.coupleName || '',
      gameId: roomRow.gameId,
      roomCode: roomRow.roomCode,
      status: 'pending',
      isRead: false,
      isDismissed: false,
      metadataJson: JSON.stringify({
        roomCode: roomRow.roomCode,
        gameId: roomRow.gameId,
        gameTitle: gameDef?.title || roomRow.gameId,
        mode: roomRow.mode,
        visibility: roomRow.visibility,
        hostCoupleName: senderCouple?.coupleName || `${sender.username}'s Couple`,
      }),
    })
    .returning();

  return {
    invitation: inserted[0],
  };
}

export async function markMailboxItemsRead(input: {
  actorUid: string;
  invitationIds?: number[];
  markAll?: boolean;
}) {
  const mailbox = await getMailboxForUser(input.actorUid);
  const targetIds = input.markAll
    ? mailbox.items.filter((i) => !i.isRead).map((i) => i.id)
    : input.invitationIds || [];

  for (const id of targetIds) {
    await db
      .update(gameInvitations)
      .set({ isRead: true, updatedAt: new Date() })
      .where(eq(gameInvitations.id, id));
  }

  return await getMailboxForUser(input.actorUid);
}

export async function dismissMailboxItems(input: {
  actorUid: string;
  invitationIds?: number[];
  dismissCompletedAndExpired?: boolean;
}) {
  const mailbox = await getMailboxForUser(input.actorUid);
  const targetIds = input.dismissCompletedAndExpired
    ? mailbox.items
        .filter((i) => i.status !== 'pending')
        .map((i) => i.id)
    : input.invitationIds || [];

  for (const id of targetIds) {
    await db
      .update(gameInvitations)
      .set({ isDismissed: true, isRead: true, updatedAt: new Date() })
      .where(eq(gameInvitations.id, id));
  }

  return await getMailboxForUser(input.actorUid);
}

export async function respondToMailboxItem(input: {
  actorUid: string;
  invitationId: number;
  accept: boolean;
}) {
  await expireStaleGameInvitations();

  const rows = await db
    .select()
    .from(gameInvitations)
    .where(eq(gameInvitations.id, input.invitationId));
  if (!rows.length) {
    throw new Error('Notification or invitation not found in Mailbox.');
  }
  const inv = rows[0];

  // Mark as read immediately
  if (inv.targetUid === input.actorUid) {
    await db
      .update(gameInvitations)
      .set({ isRead: true, updatedAt: new Date() })
      .where(eq(gameInvitations.id, inv.id));
  }

  if (inv.status !== 'pending') {
    throw new Error(`This request has already been ${inv.status}.`);
  }

  // Handle Couple Pairing Request ('couple_request')
  if (inv.inviteType === 'couple_request') {
    if (!input.accept) {
      // Allow either target to decline OR sender to cancel their outgoing request
      if (inv.targetUid !== input.actorUid && inv.senderUid !== input.actorUid) {
        throw new Error('Forbidden: You are not authorized to modify this Couple Pairing Request.');
      }
      const nextStatus = inv.senderUid === input.actorUid ? 'cancelled' : 'declined';
      await db
        .update(gameInvitations)
        .set({ status: nextStatus, isRead: true, updatedAt: new Date() })
        .where(eq(gameInvitations.id, inv.id));

      if (inv.roomCode) {
        await db
          .update(couplePairings)
          .set({ status: 'unpaired', updatedAt: new Date() })
          .where(eq(couplePairings.pairingCode, inv.roomCode));
      }

      return {
        status: nextStatus,
        targetSection: 'mailbox' as const,
        coupleContext: await getCoupleContextForUser(input.actorUid),
        mailbox: await getMailboxForUser(input.actorUid),
      };
    }

    // Strict authorization check: only the recipient (targetUid) can accept a pairing request
    if (inv.targetUid !== input.actorUid) {
      throw new Error(
        'Forbidden: Only the invited recipient can accept this Couple Pairing Request.'
      );
    }

    const pairingRows = await db
      .select()
      .from(couplePairings)
      .where(eq(couplePairings.pairingCode, inv.roomCode));
    if (!pairingRows.length) {
      throw new Error('Underlying couple pairing record was not found.');
    }
    const pairingRow = pairingRows[0];

    await activateCoupleRelationship({
      pairingRowId: pairingRow.id,
      requesterUid: pairingRow.requesterUid,
      partnerUid: input.actorUid,
    });

    return {
      status: 'accepted',
      targetSection: 'couple-profile' as const,
      coupleContext: await getCoupleContextForUser(input.actorUid),
      mailbox: await getMailboxForUser(input.actorUid),
    };
  }

  // Handle 'other' extensible system notifications
  if (inv.inviteType === 'other') {
    const nextStatus = input.accept ? 'accepted' : 'declined';
    await db
      .update(gameInvitations)
      .set({ status: nextStatus, isRead: true, updatedAt: new Date() })
      .where(eq(gameInvitations.id, inv.id));
    return {
      status: nextStatus,
      targetSection: 'mailbox' as const,
      mailbox: await getMailboxForUser(input.actorUid),
    };
  }

  // Handle Game, Team, Party, and Room Invitations ('1v1', '2v2_partner_team', '2v2', '2v2_room', 'party', 'room_invite')
  const gameResult = await respondToGameInvitation({
    actorUid: input.actorUid,
    invitationId: inv.id,
    accept: input.accept,
  });

  if (!input.accept) {
    return {
      status: 'declined',
      targetSection: 'mailbox' as const,
      room: null,
      mailbox: await getMailboxForUser(input.actorUid),
    };
  }

  const roomMode =
    gameResult.room?.mode ||
    (inv.inviteType === 'party'
      ? 'party'
      : inv.inviteType.startsWith('2v2')
      ? '2v2'
      : '1v1');

  const targetSection =
    roomMode === 'party'
      ? ('mp-party' as const)
      : roomMode === '2v2'
      ? ('mp-2v2' as const)
      : ('mp-1v1' as const);

  return {
    status: 'accepted',
    targetSection,
    room: gameResult.room || null,
    teamLobby: 'teamLobby' in gameResult ? gameResult.teamLobby : null,
    gameId: gameResult.room?.gameId || inv.gameId,
    mode: roomMode,
    mailbox: await getMailboxForUser(input.actorUid),
  };
}

/* ============================================================================
   COUPLE VOICE CHAT (LIVEKIT + WEBRTC REAL-TIME AUDIO FOR PAIRED PARTNERS)
   ============================================================================ */

export interface CoupleVoiceAudioPacket {
  id: string;
  senderUid: string;
  senderUsername?: string;
  mimeType: string;
  dataBase64: string;
  timestamp: number;
}

export interface CoupleVoiceSignalingPayload {
  offer?: { type: string; sdp: string } | null;
  answer?: { type: string; sdp: string } | null;
  callerCandidates?: Array<Record<string, unknown>>;
  calleeCandidates?: Array<Record<string, unknown>>;
  audioPackets?: CoupleVoiceAudioPacket[];
  reconnectSeq?: number;
  participantState?: Record<
    string,
    {
      micMuted: boolean;
      speakerDeafened: boolean;
      speakingLevel?: number;
      updatedAt: number;
    }
  >;
}

const voiceSignalingLocks = new Map<string, Promise<unknown>>();

async function withVoiceCallLock<T>(callId: string, fn: () => Promise<T>): Promise<T> {
  const prev = voiceSignalingLocks.get(callId) || Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  voiceSignalingLocks.set(callId, next);
  try {
    return await next;
  } finally {
    if (voiceSignalingLocks.get(callId) === next) {
      voiceSignalingLocks.delete(callId);
    }
  }
}

function parseVoiceSignaling(raw: string | null | undefined): CoupleVoiceSignalingPayload & {
  participantStates?: CoupleVoiceSignalingPayload['participantState'];
} {
  try {
    const parsed = JSON.parse(raw || '{}') as CoupleVoiceSignalingPayload & {
      participantStates?: CoupleVoiceSignalingPayload['participantState'];
    };
    const mergedStates = parsed.participantState || parsed.participantStates || {};
    return {
      ...parsed,
      participantState: mergedStates,
      participantStates: mergedStates,
    };
  } catch {
    return {};
  }
}

export async function getCoupleVoiceChatState(actorUid: string) {
  const livekitConfigured = Boolean(
    process.env.LIVEKIT_URL &&
      process.env.LIVEKIT_API_KEY &&
      process.env.LIVEKIT_API_SECRET
  );
  const livekitInfo = {
    configured: livekitConfigured,
    url: process.env.LIVEKIT_URL || null,
  };

  if (!actorUid) {
    return {
      authorized: false,
      paired: false,
      reason: 'Sign in required.',
      coupleId: 0,
      coupleName: '',
      roomName: '',
      selfProfile: null,
      myProfile: null,
      partnerProfile: null,
      activeCall: null,
      callHistory: [],
      recentCalls: [],
      livekitConfigured,
      livekit: livekitInfo,
    };
  }

  const coupleCtx = await getCoupleContextForUser(actorUid);
  if (!coupleCtx.activeCouple || coupleCtx.activeCouple.status !== 'active') {
    return {
      authorized: false,
      paired: false,
      reason: 'Active couple pairing is required to access Couple Voice Chat.',
      coupleId: 0,
      coupleName: '',
      roomName: '',
      selfProfile: null,
      myProfile: null,
      partnerProfile: null,
      activeCall: null,
      callHistory: [],
      recentCalls: [],
      livekitConfigured,
      livekit: livekitInfo,
    };
  }

  const c = coupleCtx.activeCouple;
  const actorIsReq = c.requesterUid === actorUid;
  const selfProfile = actorIsReq ? c.requesterProfile : c.partnerProfile;
  const partnerProfile = actorIsReq ? c.partnerProfile : c.requesterProfile;

  if (!selfProfile || !partnerProfile) {
    return {
      authorized: false,
      paired: false,
      reason: 'Both partners must have registered accounts to use Couple Voice Chat.',
      coupleId: c.id,
      coupleName: c.coupleName,
      roomName: `couple-voice-${c.id}`,
      selfProfile: selfProfile || null,
      myProfile: selfProfile || null,
      partnerProfile: partnerProfile || null,
      activeCall: null,
      callHistory: [],
      recentCalls: [],
      livekitConfigured,
      livekit: livekitInfo,
    };
  }

  // Automatically expire unanswered ringing calls older than 45 seconds as 'missed'
  const allCalls = await db
    .select()
    .from(coupleVoiceCalls)
    .where(eq(coupleVoiceCalls.coupleId, c.id))
    .orderBy(desc(coupleVoiceCalls.createdAt));

  const nowMs = Date.now();
  for (const call of allCalls) {
    if (call.status === 'ringing') {
      const createdMs = call.createdAt ? new Date(call.createdAt).getTime() : nowMs;
      if (nowMs - createdMs > 45_000) {
        await db
          .update(coupleVoiceCalls)
          .set({
            status: 'missed',
            endedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(coupleVoiceCalls.id, call.id));
        call.status = 'missed';
        call.endedAt = new Date();
      }
    }
  }

  const activeCallRow =
    allCalls.find(
      (call) =>
        call.status === 'ringing' ||
        call.status === 'connecting' ||
        call.status === 'connected'
    ) || null;

  const activeCall = activeCallRow
    ? {
        ...activeCallRow,
        signaling: parseVoiceSignaling(activeCallRow.signalingJson),
        elapsedSeconds:
          activeCallRow.status === 'connected' && activeCallRow.connectedAt
            ? Math.max(
                0,
                Math.floor(
                  (nowMs - new Date(activeCallRow.connectedAt).getTime()) / 1000
                )
              )
            : 0,
      }
    : null;

  const callHistory = allCalls.slice(0, 15).map((call) => ({
    id: call.id,
    callId: call.callId,
    coupleId: call.coupleId,
    callerUid: call.callerUid,
    callerUsername: call.callerUsername,
    calleeUid: call.calleeUid,
    calleeUsername: call.calleeUsername,
    status: call.status,
    durationSeconds: call.durationSeconds || 0,
    createdAt: call.createdAt ? new Date(call.createdAt).toISOString() : new Date().toISOString(),
    connectedAt: call.connectedAt ? new Date(call.connectedAt).toISOString() : null,
    endedAt: call.endedAt ? new Date(call.endedAt).toISOString() : null,
    updatedAt: call.updatedAt ? new Date(call.updatedAt).toISOString() : new Date().toISOString(),
  }));

  return {
    authorized: true,
    paired: true,
    coupleId: c.id,
    coupleName: c.coupleName || `${selfProfile.username} & ${partnerProfile.username}`,
    coupleBanner: c.coupleBanner || 'banner-sketchbook-grid',
    equippedCoupleSkin: c.equippedCoupleSkin || 'skin-classic-notebook',
    roomName: `couple-voice-${c.id}`,
    selfProfile,
    myProfile: selfProfile,
    partnerProfile,
    activeCall,
    callHistory,
    recentCalls: callHistory,
    livekitConfigured,
    livekit: livekitInfo,
  };
}

export async function issueCoupleLiveKitToken(actorUid: string) {
  const state = await getCoupleVoiceChatState(actorUid);
  if (!state.authorized || !state.selfProfile || !state.partnerProfile) {
    throw new Error(
      state.reason || 'Unauthorized: Only actively paired partners can access this couple voice room.'
    );
  }

  const roomName = state.roomName;
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  const livekitUrl = process.env.LIVEKIT_URL || '';

  if (apiKey && apiSecret && livekitUrl) {
    const at = new AccessToken(apiKey, apiSecret, {
      identity: state.selfProfile.uid,
      name: state.selfProfile.username,
      ttl: '2h',
    });
    at.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });
    const token = await at.toJwt();
    return {
      mode: 'livekit' as const,
      livekitUrl,
      token,
      roomName,
      coupleId: state.coupleId,
    };
  }

  // Fallback to authenticated server-authorized WebRTC room token when LiveKit cloud env vars are not set
  const fallbackToken = createSignedSessionToken(state.selfProfile.uid, roomName);
  return {
    mode: 'webrtc_direct' as const,
    livekitUrl: '',
    token: fallbackToken,
    roomName,
    coupleId: state.coupleId,
  };
}

export async function startCoupleVoiceCall(actorUid: string) {
  const state = await getCoupleVoiceChatState(actorUid);
  if (!state.authorized || !state.selfProfile || !state.partnerProfile) {
    throw new Error(
      state.reason || 'Only actively paired partners can start a Couple Voice Call.'
    );
  }

  // If there is already an active call for this couple, return or connect it
  if (state.activeCall) {
    if (
      state.activeCall.status === 'ringing' &&
      state.activeCall.calleeUid === actorUid
    ) {
      return await respondCoupleVoiceCall({
        actorUid,
        callId: state.activeCall.callId,
        accept: true,
      });
    }
    return state;
  }

  const callId = `cvc-${state.coupleId}-${Date.now()}`;
  const initialSignaling: CoupleVoiceSignalingPayload = {
    offer: null,
    answer: null,
    callerCandidates: [],
    calleeCandidates: [],
    participantState: {
      [state.selfProfile.uid]: {
        micMuted: false,
        speakerDeafened: false,
        updatedAt: Date.now(),
      },
      [state.partnerProfile.uid]: {
        micMuted: false,
        speakerDeafened: false,
        updatedAt: Date.now(),
      },
    },
  };

  await db.insert(coupleVoiceCalls).values({
    callId,
    coupleId: state.coupleId,
    roomName: state.roomName,
    callerUid: state.selfProfile.uid,
    callerUsername: state.selfProfile.username,
    callerAvatar: state.selfProfile.avatar,
    calleeUid: state.partnerProfile.uid,
    calleeUsername: state.partnerProfile.username,
    calleeAvatar: state.partnerProfile.avatar,
    status: 'ringing',
    signalingJson: JSON.stringify(initialSignaling),
    durationSeconds: 0,
  });

  return await getCoupleVoiceChatState(actorUid);
}

export async function respondCoupleVoiceCall(input: {
  actorUid: string;
  callId: string;
  accept: boolean;
}) {
  const state = await getCoupleVoiceChatState(input.actorUid);
  if (!state.authorized || !state.selfProfile) {
    throw new Error('Unauthorized access to Couple Voice Call.');
  }

  const rows = await db
    .select()
    .from(coupleVoiceCalls)
    .where(eq(coupleVoiceCalls.callId, input.callId));
  if (!rows.length) {
    throw new Error('Voice call session not found.');
  }
  const call = rows[0];
  if (call.coupleId !== state.coupleId) {
    throw new Error('You do not have permission to access another couple’s voice call.');
  }

  const now = new Date();
  if (!input.accept) {
    await db
      .update(coupleVoiceCalls)
      .set({
        status: 'declined',
        endedAt: now,
        updatedAt: now,
      })
      .where(eq(coupleVoiceCalls.id, call.id));
    return await getCoupleVoiceChatState(input.actorUid);
  }

  await db
    .update(coupleVoiceCalls)
    .set({
      status: 'connected',
      connectedAt: call.connectedAt || now,
      updatedAt: now,
    })
    .where(eq(coupleVoiceCalls.id, call.id));

  return await getCoupleVoiceChatState(input.actorUid);
}

export async function endCoupleVoiceCall(input: {
  actorUid: string;
  callId?: string;
}) {
  const state = await getCoupleVoiceChatState(input.actorUid);
  if (!state.authorized) {
    throw new Error('Unauthorized access to Couple Voice Call.');
  }

  const targetCallId = input.callId || state.activeCall?.callId;
  if (!targetCallId) {
    return state;
  }

  const rows = await db
    .select()
    .from(coupleVoiceCalls)
    .where(eq(coupleVoiceCalls.callId, targetCallId));
  if (!rows.length) {
    return state;
  }
  const call = rows[0];
  if (call.coupleId !== state.coupleId) {
    throw new Error('Unauthorized access to voice call.');
  }

  const now = new Date();
  const wasRinging = call.status === 'ringing';
  const durationSeconds =
    call.connectedAt && !wasRinging
      ? Math.max(
          1,
          Math.floor((now.getTime() - new Date(call.connectedAt).getTime()) / 1000)
        )
      : 0;

  await db
    .update(coupleVoiceCalls)
    .set({
      status: wasRinging ? 'missed' : 'ended',
      durationSeconds,
      endedAt: now,
      updatedAt: now,
    })
    .where(eq(coupleVoiceCalls.id, call.id));

  return await getCoupleVoiceChatState(input.actorUid);
}

export async function syncCoupleVoiceSignaling(input: {
  actorUid: string;
  callId: string;
  offer?: { type: string; sdp: string } | null;
  answer?: { type: string; sdp: string } | null;
  iceCandidate?: Record<string, unknown> | null;
  iceCandidates?: Array<Record<string, unknown>> | null;
  audioPacket?: CoupleVoiceAudioPacket | null;
  reconnectRestart?: boolean;
  micMuted?: boolean;
  speakerDeafened?: boolean;
  speakingLevel?: number;
}) {
  const state = await getCoupleVoiceChatState(input.actorUid);
  if (!state.authorized || !state.selfProfile) {
    throw new Error('Unauthorized access to Couple Voice Call.');
  }

  await withVoiceCallLock(input.callId, async () => {
    const rows = await db
      .select()
      .from(coupleVoiceCalls)
      .where(eq(coupleVoiceCalls.callId, input.callId));
    if (!rows.length) {
      throw new Error('Voice call session not found.');
    }
    const call = rows[0];
    if (call.coupleId !== state.coupleId) {
      throw new Error('Forbidden: Call belongs to a different couple.');
    }

    const sig = parseVoiceSignaling(call.signalingJson);

    if (input.reconnectRestart) {
      sig.offer = null;
      sig.answer = null;
      sig.callerCandidates = [];
      sig.calleeCandidates = [];
      sig.reconnectSeq = (Number(sig.reconnectSeq) || 0) + 1;
    }

    if (input.offer) {
      sig.offer = input.offer;
      // When a fresh offer arrives, clear stale answer so callee generates a matching answer
      if (!input.answer) {
        sig.answer = null;
      }
    }
    if (input.answer) {
      sig.answer = input.answer;
    }

    const incomingCandidates: Array<Record<string, unknown>> = [];
    if (input.iceCandidate && typeof input.iceCandidate === 'object') {
      incomingCandidates.push(input.iceCandidate);
    }
    if (Array.isArray(input.iceCandidates)) {
      for (const cand of input.iceCandidates) {
        if (cand && typeof cand === 'object') incomingCandidates.push(cand);
      }
    }

    if (incomingCandidates.length > 0) {
      if (call.callerUid === input.actorUid) {
        sig.callerCandidates = [
          ...(sig.callerCandidates || []),
          ...incomingCandidates,
        ].slice(-40);
      } else {
        sig.calleeCandidates = [
          ...(sig.calleeCandidates || []),
          ...incomingCandidates,
        ].slice(-40);
      }
    }

    if (
      input.audioPacket &&
      typeof input.audioPacket.dataBase64 === 'string' &&
      input.audioPacket.dataBase64.length > 0 &&
      input.audioPacket.dataBase64.length < 180_000
    ) {
      const cutoff = Date.now() - 8_000;
      const existingPackets = (sig.audioPackets || []).filter(
        (p) => p && p.timestamp >= cutoff
      );
      sig.audioPackets = [
        ...existingPackets,
        {
          id: input.audioPacket.id || `pkt-${input.actorUid}-${Date.now()}`,
          senderUid: input.actorUid,
          senderUsername: state.selfProfile?.username || 'Partner',
          mimeType: input.audioPacket.mimeType || 'audio/wav',
          dataBase64: input.audioPacket.dataBase64,
          timestamp: Date.now(),
        },
      ].slice(-14);
    }

    const prevParticipant = sig.participantState?.[input.actorUid] || {
      micMuted: false,
      speakerDeafened: false,
      speakingLevel: 0,
      updatedAt: Date.now(),
    };

    sig.participantState = {
      ...(sig.participantState || {}),
      [input.actorUid]: {
        micMuted:
          input.micMuted !== undefined ? input.micMuted : prevParticipant.micMuted,
        speakerDeafened:
          input.speakerDeafened !== undefined
            ? input.speakerDeafened
            : prevParticipant.speakerDeafened,
        speakingLevel:
          input.speakingLevel !== undefined
            ? input.speakingLevel
            : prevParticipant.speakingLevel,
        updatedAt: Date.now(),
      },
    };

    const now = new Date();
    const durationSeconds =
      call.status === 'connected' && call.connectedAt
        ? Math.max(
            0,
            Math.floor((now.getTime() - new Date(call.connectedAt).getTime()) / 1000)
          )
        : call.durationSeconds || 0;

    await db
      .update(coupleVoiceCalls)
      .set({
        signalingJson: JSON.stringify(sig),
        durationSeconds,
        updatedAt: now,
      })
      .where(eq(coupleVoiceCalls.id, call.id));
  });

  return await getCoupleVoiceChatState(input.actorUid);
}

/* ============================================================================
   AUTHORITATIVE POST-GAME REMATCH SYSTEM (NEW MATCH ID + SIDE SWAPPING)
   ============================================================================ */

export interface RoomRematchStatePayload {
  status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
  requesterUid: string;
  requesterUsername: string;
  requestedAt: number;
  expiresAt: number;
  nextRoomCode?: string | null;
  respondedByUid?: string | null;
  respondedByUsername?: string | null;
  updatedAt: number;
}

export async function requestRoomRematch(input: {
  actorUid: string;
  roomCode: string;
}) {
  const cleanCode = input.roomCode.trim().toUpperCase();
  const room = await getRoomByCode(cleanCode);
  if (!room) {
    throw new Error(`Match room #${cleanCode} not found.`);
  }

  const players: RoomParticipantPayload[] = JSON.parse(room.playersJson || '[]');
  const actorPlayer = players.find((p) => p.uid === input.actorUid);
  if (!actorPlayer) {
    throw new Error('Only participants of this completed match can request a rematch.');
  }

  const gameState = JSON.parse(room.gameStateJson || '{}') as Record<string, unknown>;
  const existingRematch = gameState.rematchState as RoomRematchStatePayload | undefined;
  const now = Date.now();

  // If a rematch was already accepted and created a new room, return it idempotently
  if (existingRematch?.status === 'accepted' && existingRematch.nextRoomCode) {
    const nextRoom = await getRoomByCode(existingRematch.nextRoomCode);
    if (nextRoom) {
      return { room, nextRoom, rematchState: existingRematch };
    }
  }

  // If the opponent ALREADY requested a rematch that is still pending and not expired, auto-accept it!
  if (
    existingRematch?.status === 'pending' &&
    existingRematch.requesterUid !== input.actorUid &&
    existingRematch.expiresAt > now
  ) {
    return await respondRoomRematch({
      actorUid: input.actorUid,
      roomCode: cleanCode,
      accept: true,
    });
  }

  // Prevent duplicate pending rematch requests by the same player
  if (
    existingRematch?.status === 'pending' &&
    existingRematch.requesterUid === input.actorUid &&
    existingRematch.expiresAt > now
  ) {
    return { room, nextRoom: null, rematchState: existingRematch };
  }

  // Verify at least one opponent is present in the room
  const opponents = players.filter((p) => p.uid !== input.actorUid);
  if (opponents.length === 0) {
    throw new Error('Opponent is no longer in this match room.');
  }

  const rematchState: RoomRematchStatePayload = {
    status: 'pending',
    requesterUid: input.actorUid,
    requesterUsername: actorPlayer.username,
    requestedAt: now,
    expiresAt: now + 60_000,
    nextRoomCode: null,
    updatedAt: now,
  };

  const nextGameState = {
    ...gameState,
    rematchState,
    stateVersion: (Number(gameState.stateVersion) || 1) + 1,
  };

  await db
    .update(rooms)
    .set({
      status: 'finished',
      gameStateJson: JSON.stringify(nextGameState),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, cleanCode));

  const updatedRoom = await getRoomByCode(cleanCode);
  return { room: updatedRoom, nextRoom: null, rematchState };
}

export async function respondRoomRematch(input: {
  actorUid: string;
  roomCode: string;
  accept: boolean;
}) {
  const cleanCode = input.roomCode.trim().toUpperCase();
  const room = await getRoomByCode(cleanCode);
  if (!room) {
    throw new Error(`Match room #${cleanCode} not found.`);
  }

  const players: RoomParticipantPayload[] = JSON.parse(room.playersJson || '[]');
  const teams: RoomCoupleTeamPayload[] = JSON.parse(room.teamsJson || '[]');
  const prevSettings: Record<string, unknown> = JSON.parse(room.settingsJson || '{}');
  const gameState = JSON.parse(room.gameStateJson || '{}') as Record<string, unknown>;

  const actorPlayer = players.find((p) => p.uid === input.actorUid);
  if (!actorPlayer) {
    throw new Error('Only participants of this completed match can respond to a rematch.');
  }

  const existingRematch = gameState.rematchState as RoomRematchStatePayload | undefined;
  const now = Date.now();

  if (existingRematch?.status === 'accepted' && existingRematch.nextRoomCode) {
    const nextRoom = await getRoomByCode(existingRematch.nextRoomCode);
    if (nextRoom) {
      return { room, nextRoom, rematchState: existingRematch };
    }
  }

  if (!existingRematch || existingRematch.status !== 'pending') {
    throw new Error('There is no active pending rematch request for this match.');
  }

  if (existingRematch.expiresAt <= now) {
    const expiredRematch: RoomRematchStatePayload = {
      ...existingRematch,
      status: 'expired',
      updatedAt: now,
    };
    await db
      .update(rooms)
      .set({
        status: 'finished',
        gameStateJson: JSON.stringify({
          ...gameState,
          rematchState: expiredRematch,
          stateVersion: (Number(gameState.stateVersion) || 1) + 1,
        }),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, cleanCode));
    throw new Error('This rematch request has expired.');
  }

  if (existingRematch.requesterUid === input.actorUid) {
    throw new Error('Your opponent must explicitly accept your rematch request.');
  }

  if (!input.accept) {
    const declinedRematch: RoomRematchStatePayload = {
      ...existingRematch,
      status: 'declined',
      respondedByUid: input.actorUid,
      respondedByUsername: actorPlayer.username,
      updatedAt: now,
    };
    const nextGameState = {
      ...gameState,
      rematchState: declinedRematch,
      stateVersion: (Number(gameState.stateVersion) || 1) + 1,
    };
    await db
      .update(rooms)
      .set({
        status: 'finished',
        gameStateJson: JSON.stringify(nextGameState),
        updatedAt: new Date(),
      })
      .where(eq(rooms.roomCode, cleanCode));
    const updatedRoom = await getRoomByCode(cleanCode);
    return { room: updatedRoom, nextRoom: null, rematchState: declinedRematch };
  }

  // Accepted! Create a brand-new match room with a new unique roomCode, carry over settings, and swap sides
  const effectiveMode: '1v1' | '2v2' | 'party' =
    room.mode === 'party' ? 'party' : room.mode === '2v2' ? '2v2' : '1v1';

  const swappedHostColor =
    room.gameId === 'chess'
      ? gameState.whiteUid === room.hostUid
        ? 'b'
        : 'w'
      : undefined;

  const carriedSettings: Record<string, unknown> = {
    ...prevSettings,
    rematchFromRoomCode: cleanCode,
    ...(room.gameId === 'chess'
      ? {
          hostColorPreference: swappedHostColor,
          timePresetId: gameState.timePresetId || prevSettings.timePresetId || 'rapid-10-0',
          timeControlLabel:
            gameState.timeControlLabel || prevSettings.timeControlLabel || 'Rapid 10+0',
          initialTimeMs: Number(
            gameState.initialTimeMs || prevSettings.initialTimeMs || 600_000
          ),
          incrementSeconds: Number(
            gameState.incrementSeconds ?? prevSettings.incrementSeconds ?? 5
          ),
          isUnlimited: Boolean(
            gameState.isUnlimited ?? prevSettings.isUnlimited ?? false
          ),
        }
      : {}),
  };

  const newRoomRaw = await createValidatedMultiplayerRoom({
    hostUid: room.hostUid,
    gameId: room.gameId,
    mode: effectiveMode,
    visibility: 'private',
    joinPolicy: 'immediate',
    invitedUids: players.map((p) => p.uid),
    settings: carriedSettings,
    includePairedPartner: effectiveMode !== '1v1',
    internalAllow1v1: true,
  });

  const resetPlayers = players.map((p) => ({
    ...p,
    ready: true,
    joinedAt: new Date().toISOString(),
  }));
  const resetTeams = teams.map((t) => ({
    ...t,
    bothJoined: true,
    bothReady: true,
    members: (t.members || []).map((m) => ({
      ...m,
      joined: true,
      ready: true,
    })),
  }));

  const freshInitialState = buildInitialMatchGameState({
    gameId: room.gameId,
    mode: effectiveMode,
    hostUid: room.hostUid,
    players: resetPlayers,
    teams: resetTeams,
    settings: carriedSettings,
    existingState: {
      sessionSeed: generateFreshGameSeed(),
      stateVersion: 1,
      turnSlot: gameState.turnSlot === 1 ? 2 : 1,
    },
  });

  await db
    .update(rooms)
    .set({
      status: 'playing',
      playersJson: JSON.stringify(resetPlayers),
      teamsJson: JSON.stringify(resetTeams),
      settingsJson: JSON.stringify(carriedSettings),
      gameStateJson: JSON.stringify(freshInitialState),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, newRoomRaw.roomCode));

  const acceptedRematch: RoomRematchStatePayload = {
    ...existingRematch,
    status: 'accepted',
    nextRoomCode: newRoomRaw.roomCode,
    respondedByUid: input.actorUid,
    respondedByUsername: actorPlayer.username,
    updatedAt: now,
  };

  const finishedRoomState = {
    ...gameState,
    rematchState: acceptedRematch,
    stateVersion: (Number(gameState.stateVersion) || 1) + 1,
  };

  await db
    .update(rooms)
    .set({
      status: 'finished',
      gameStateJson: JSON.stringify(finishedRoomState),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, cleanCode));

  const [updatedOldRoom, hydratedNewRoom] = await Promise.all([
    getRoomByCode(cleanCode),
    getRoomByCode(newRoomRaw.roomCode),
  ]);

  return {
    room: updatedOldRoom,
    nextRoom: hydratedNewRoom,
    rematchState: acceptedRematch,
  };
}

export async function cancelRoomRematch(input: {
  actorUid: string;
  roomCode: string;
  reason?: 'cancelled' | 'player_left';
}) {
  const cleanCode = input.roomCode.trim().toUpperCase();
  const room = await getRoomByCode(cleanCode);
  if (!room) {
    return { room: null, rematchState: null };
  }

  const gameState = JSON.parse(room.gameStateJson || '{}') as Record<string, unknown>;
  const existingRematch = gameState.rematchState as RoomRematchStatePayload | undefined;
  const now = Date.now();

  const nextRematch: RoomRematchStatePayload = existingRematch
    ? {
        ...existingRematch,
        status: input.reason === 'player_left' ? 'declined' : 'cancelled',
        respondedByUid: input.actorUid,
        updatedAt: now,
      }
    : {
        status: 'cancelled',
        requesterUid: input.actorUid,
        requesterUsername: 'Player',
        requestedAt: now,
        expiresAt: now,
        updatedAt: now,
      };

  const nextGameState = {
    ...gameState,
    rematchState: nextRematch,
    stateVersion: (Number(gameState.stateVersion) || 1) + 1,
  };

  await db
    .update(rooms)
    .set({
      status: 'finished',
      gameStateJson: JSON.stringify(nextGameState),
      updatedAt: new Date(),
    })
    .where(eq(rooms.roomCode, cleanCode));

  await db
    .update(gameInvitations)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(
      and(
        eq(gameInvitations.roomCode, cleanCode),
        or(
          eq(gameInvitations.status, 'pending'),
          eq(gameInvitations.status, 'accepted')
        )
      )
    );

  const updatedRoom = await getRoomByCode(cleanCode);
  return { room: updatedRoom, rematchState: nextRematch };
}

export async function testLiveKitAndVoiceDiagnostics(actorUid?: string) {
  const hasLivekitUrl = Boolean(process.env.LIVEKIT_URL?.trim());
  const hasLivekitApiKey = Boolean(process.env.LIVEKIT_API_KEY?.trim());
  const hasLivekitApiSecret = Boolean(process.env.LIVEKIT_API_SECRET?.trim());
  const livekitFullyConfigured =
    hasLivekitUrl && hasLivekitApiKey && hasLivekitApiSecret;

  // Test LiveKit AccessToken SDK signing (works with configured keys or self-test keys)
  let sdkJwtSignWorking = false;
  let sampleTokenLength = 0;
  try {
    const testKey = process.env.LIVEKIT_API_KEY?.trim() || 'APItestDiagnosticsKey';
    const testSecret =
      process.env.LIVEKIT_API_SECRET?.trim() ||
      'SecretTestDiagnosticsKeyForLiveKitJwtSigning123456';
    const at = new AccessToken(testKey, testSecret, {
      identity: actorUid || 'diagnostic-user',
      name: 'Diagnostic Probe',
      ttl: '5m',
    });
    at.addGrant({
      roomJoin: true,
      room: 'couple-voice-diagnostic',
      canPublish: true,
      canSubscribe: true,
    });
    const jwt = await at.toJwt();
    sdkJwtSignWorking = typeof jwt === 'string' && jwt.split('.').length === 3;
    sampleTokenLength = jwt.length;
  } catch {
    sdkJwtSignWorking = false;
  }

  // Test database tables (couple_voice_calls & game_invitations)
  const voiceCallsRows = await db.select().from(coupleVoiceCalls).limit(5);
  const mailboxRows = await db.select().from(gameInvitations).limit(5);

  const voiceState = actorUid ? await getCoupleVoiceChatState(actorUid) : null;

  return {
    ok: true,
    timestamp: new Date().toISOString(),
    livekit: {
      sdkInstalled: true,
      sdkJwtSignWorking,
      sampleTokenLength,
      envConfigured: livekitFullyConfigured,
      hasLivekitUrl,
      hasLivekitApiKey,
      hasLivekitApiSecret,
      activeTransportMode: livekitFullyConfigured
        ? ('livekit_cloud_sfu' as const)
        : ('webrtc_p2p_server_signaling' as const),
      summary: livekitFullyConfigured
        ? `LiveKit Cloud SFU is configured (${process.env.LIVEKIT_URL}) and issuing signed JWT room tokens.`
        : 'LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET are not set in environment variables; automatic Authenticated WebRTC P2P + Server SDP/ICE Signaling fallback is active and ready.',
    },
    subsystems: {
      databaseConnected: true,
      coupleVoiceCallsTableReady: Array.isArray(voiceCallsRows),
      universalMailboxTableReady: Array.isArray(mailboxRows),
      coupleVoiceAuthorized: Boolean(voiceState?.authorized),
    },
  };
}






