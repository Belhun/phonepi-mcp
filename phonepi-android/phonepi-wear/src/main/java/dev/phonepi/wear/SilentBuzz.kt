package dev.phonepi.wear

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import androidx.core.content.ContextCompat

/**
 * Vibration-only buzz plus a silent watch card.
 * WearableListenerService is enough on Wear OS 5. Play Services binds it for
 * the message and unbinds after. No foreground service.
 */
object SilentBuzz {
    const val CHANNEL_VISUAL = "phonewatch_silent"
    const val CHANNEL_FALLBACK = "phonewatch_haptic_fallback"
    const val NOTIFICATION_ID = 0x7068_7701

    data class Outcome(val ok: Boolean, val message: String)

    fun play(context: Context, buzz: WatchBuzz): Outcome {
        val app = context.applicationContext
        val canNotify = canPost(app)
        val vibrator = app.getSystemService(Vibrator::class.java)
        val hasVibrator = vibrator?.hasVibrator() == true
        val plan = WatchBuzzProtocol.delivery(hasVibrator, canNotify)
        if (!plan.haptic && !plan.card) {
            return Outcome(false, "Could not buzz this watch.")
        }
        if (plan.sound) {
            return Outcome(false, "Could not buzz this watch.")
        }
        val cardPosted = if (plan.card) {
            runCatching { post(app, buzz, plan.cardVibrates) }.isSuccess
        } else {
            false
        }
        val hapticOk = if (plan.haptic && vibrator != null) {
            runCatching { vibrate(vibrator, buzz) }.isSuccess
        } else {
            false
        }
        val message = when {
            hapticOk && cardPosted -> "Buzzed. Silent card posted."
            hapticOk -> "Buzzed. Allow notifications to see the card."
            cardPosted -> "Silent card posted."
            else -> "Could not buzz this watch."
        }
        return Outcome(hapticOk || cardPosted, message)
    }

    fun canPost(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= 33) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return false
        }
        val manager = context.getSystemService(NotificationManager::class.java) ?: return false
        return manager.areNotificationsEnabled()
    }

    private fun vibrate(vibrator: Vibrator, buzz: WatchBuzz) {
        val wave = WatchBuzzProtocol.wave(buzz.pattern, buzz.intensity)
        val effect = VibrationEffect.createWaveform(wave.timings, wave.amplitudes, wave.repeat)
        val attrs = VibrationAttributes.Builder()
            .setUsage(VibrationAttributes.USAGE_NOTIFICATION)
            .build()
        vibrator.vibrate(effect, attrs)
    }

    private fun post(context: Context, buzz: WatchBuzz, vibrateCard: Boolean) {
        val manager = context.getSystemService(NotificationManager::class.java)
            ?: error("notifications unavailable")
        val wave = WatchBuzzProtocol.wave(buzz.pattern, buzz.intensity)
        ensureChannels(manager, if (vibrateCard) wave.timings else null)
        val channelId = if (vibrateCard) CHANNEL_FALLBACK else CHANNEL_VISUAL
        val open = PendingIntent.getActivity(
            context,
            0,
            Intent(context, PhoneWatchActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = Notification.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_phonepi)
            .setContentTitle(buzz.title)
            .setContentText(buzz.body)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setLocalOnly(true)
            .setOnlyAlertOnce(false)
            .setContentIntent(open)
            .setAutoCancel(true)
        val notification = builder.build()
        notification.flags = notification.flags or Notification.FLAG_LOCAL_ONLY
        manager.notify(NOTIFICATION_ID, notification)
    }

    private fun ensureChannels(manager: NotificationManager, fallbackPattern: LongArray?) {
        val visual = NotificationChannel(
            CHANNEL_VISUAL,
            "PhoneWatch",
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "Silent cards from PhonePi. No sound."
            setSound(null, null)
            enableVibration(false)
            enableLights(false)
        }
        manager.createNotificationChannel(visual)
        if (fallbackPattern == null) return
        val fallback = NotificationChannel(
            CHANNEL_FALLBACK,
            "PhoneWatch haptic",
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "Silent vibration when the watch has no vibrator API. No sound."
            setSound(null, null)
            enableVibration(true)
            enableLights(false)
            vibrationPattern = fallbackPattern
        }
        manager.createNotificationChannel(fallback)
    }
}
