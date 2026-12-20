package app.rhodon.notes

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * Calendar reminders while Rhodon is closed. The page sends the coming two weeks of
 * reminders (see calendar.js reminders()); each becomes an alarm, and the alarm posts the
 * notification. The list is kept so a reboot can set the alarms again.
 */
object Reminders {
    private const val PREFS = "reminders"
    private const val CHANNEL = "reminders"
    const val EXTRA_DATE = "calendarDate"

    fun schedule(context: Context, items: JSONArray) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val old = JSONArray(prefs.getString("items", "[]"))
        for (i in 0 until old.length()) alarms(context).cancel(pending(context, old.getJSONObject(i)))
        prefs.edit().putString("items", items.toString()).apply()
        val now = System.currentTimeMillis()
        for (i in 0 until items.length()) {
            val r = items.getJSONObject(i)
            val at = r.getLong("at")
            if (at <= now) continue
            val am = alarms(context)
            // exact where allowed (a calendar app gets USE_EXACT_ALARM), else Android may run it a few minutes late
            if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending(context, r))
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending(context, r))
        }
    }

    /** After a reboot: the saved list, alarms for what is still ahead. */
    fun restore(context: Context) =
        schedule(context, JSONArray(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("items", "[]")))

    private fun alarms(context: Context) = context.getSystemService(AlarmManager::class.java)

    private fun pending(context: Context, r: JSONObject): PendingIntent {
        val intent = Intent(context, ReminderReceiver::class.java)
            .putExtra("title", r.optString("title")).putExtra("body", r.optString("body")).putExtra("date", r.optString("date"))
        return PendingIntent.getBroadcast(context, r.getString("key").hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    fun show(context: Context, title: String, body: String, date: String) {
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Calendar reminders", NotificationManager.IMPORTANCE_HIGH))
        val open = Intent(context, MainActivity::class.java).putExtra(EXTRA_DATE, date).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val tap = PendingIntent.getActivity(context, (title + date).hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification).setContentTitle(title).setContentText(body)
            .setContentIntent(tap).setAutoCancel(true).setCategory(NotificationCompat.CATEGORY_REMINDER).build()
        // without the notification permission this is a no-op; the in-app reminder still shows
        if (NotificationManagerCompat.from(context).areNotificationsEnabled()) nm.notify((title + date).hashCode(), n)
    }
}

class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED) Reminders.restore(context)
        else Reminders.show(context, intent.getStringExtra("title") ?: "Reminder", intent.getStringExtra("body") ?: "", intent.getStringExtra("date") ?: "")
    }
}
