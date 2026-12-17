// backend/src/utils/pushHelper.js
const axios = require('axios');
const mongoose = require('mongoose');
const User = require('../models/User');

async function sendPushNotification(userId, title, body, customData = {}) {
  try {
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) return;

    const user = await User.findById(userId)
      .select('name expoPushToken isDeleted accountStatus')
      .lean();

    if (!user || user.isDeleted || user.accountStatus === 'suspended') {
      return;
    }

    if (
      typeof user.expoPushToken !== 'string' ||
      !user.expoPushToken.startsWith('ExponentPushToken')
    ) {
      console.warn(
        `⚠️ Push skipped for user ${userId} (${user.name || 'Unknown'}): no valid Expo push token saved.`
      );
      return;
    }

    const res = await axios.post(
      'https://exp.host/--/api/v2/push/send',
      {
        to: user.expoPushToken,
        sound: 'default',
        priority: 'high',
        channelId: 'default',
        title: String(title || 'YB Connect').slice(0, 100),
        body: String(body || '').slice(0, 300),
        data: { screen: 'AppointmentsScreen', ...customData },
      },
      {
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        timeout: 8000,
      }
    );

    const ticket = Array.isArray(res.data?.data) ? res.data.data[0] : res.data?.data;
    if (ticket?.status === 'error') {
      console.error(
        `❌ Expo Push Ticket Error for user ${userId}:`,
        ticket.message,
        ticket.details || ''
      );
      if (ticket.details?.error === 'DeviceNotRegistered') {
        await User.updateOne(
          { _id: userId, expoPushToken: user.expoPushToken },
          { $unset: { expoPushToken: '' } }
        ).catch(() => {});
      }
    }
  } catch (error) {
    console.error(
      '❌ Push Notification Error:',
      error.response?.data || error.message
    );
  }
}

module.exports = sendPushNotification;