package app.flashexpense.android

import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * Pure layout specification for QuickCategoriseActivity (JVM-testable so the full-width bottom
 * sheet window parameters and 2-column chip chunking can never regress into a collapsed dialog).
 */
object QuickSheetLayout {
    const val WINDOW_WIDTH: Int = ViewGroup.LayoutParams.MATCH_PARENT
    const val WINDOW_HEIGHT: Int = ViewGroup.LayoutParams.WRAP_CONTENT
    const val WINDOW_GRAVITY: Int = Gravity.BOTTOM
    const val DIM_AMOUNT: Float = 0.55f
    const val COLUMNS: Int = 2

    fun <T> chunkRows(items: List<T>, columns: Int = COLUMNS): List<List<T>> {
        require(columns >= 1) { "columns must be >= 1" }
        return items.chunked(columns)
    }
}

/**
 * Lightweight, non-exported translucent native modal sheet launched from a debit notification's
 * "Categorise" button (UpgradePhase 2, hardened in D-177).
 *
 * Opens in <50 ms right over the current app without launching MainActivity or booting WebView.
 * Configures the Dialog window AFTER setContentView() with MATCH_PARENT width, Gravity.BOTTOM,
 * transparent background, 0.55f dim behind, and bottom navigation-bar insets so it renders as a
 * spacious full-width bottom sheet on Samsung One UI and stock Android alike.
 */
class QuickCategoriseActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val eventHash = intent.getStringExtra(EXTRA_EVENT_HASH)?.takeIf { it.isNotBlank() }
        if (eventHash == null) {
            finish()
            return
        }
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
        val amountPaise = intent.getLongExtra(EXTRA_AMOUNT_PAISE, 0L)
        val payeeName = intent.getStringExtra(EXTRA_PAYEE_NAME)?.takeIf { it.isNotBlank() }
        val counterpartyRaw = intent.getStringExtra(EXTRA_COUNTERPARTY_RAW)?.takeIf { it.isNotBlank() }
        val currentSlug = intent.getStringExtra(EXTRA_CURRENT_CATEGORY)?.takeIf { it.isNotBlank() }
        val isSuggested = intent.getBooleanExtra(EXTRA_IS_SUGGESTED, false)

        setFinishOnTouchOutside(true)

        val dark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val surfaceBg = if (dark) Color.parseColor("#18191D") else Color.parseColor("#FFFFFF")
        val textPrimary = if (dark) Color.parseColor("#F4F4F6") else Color.parseColor("#111318")
        val textMuted = if (dark) Color.parseColor("#A1A6B3") else Color.parseColor("#5C6370")
        val chipBg = if (dark) Color.parseColor("#25272E") else Color.parseColor("#F3F4F6")
        val chipStroke = if (dark) Color.parseColor("#353842") else Color.parseColor("#E2E5EC")
        val accentBg = if (dark) Color.parseColor("#1B3A2D") else Color.parseColor("#E6F4EC")
        val accentText = if (dark) Color.parseColor("#6EE7B7") else Color.parseColor("#0F6A44")
        val accentStroke = if (dark) Color.parseColor("#2F6E52") else Color.parseColor("#1A8A59")

        val queue = SmsQueue(this)
        val categories = queue.categories().filter { it.slug != "uncategorised" }

        val baseBottomPad = dp(20)
        val sidePad = dp(18)
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
            setPadding(sidePad, dp(14), sidePad, baseBottomPad)
            background = GradientDrawable().apply {
                setColor(surfaceBg)
                cornerRadii = floatArrayOf(
                    dp(22).toFloat(), dp(22).toFloat(),
                    dp(22).toFloat(), dp(22).toFloat(),
                    0f, 0f, 0f, 0f,
                )
            }
            isClickable = true
        }

        // Respect Samsung 3-button / gesture navigation bar insets cleanly.
        ViewCompat.setOnApplyWindowInsetsListener(card) { v, insets ->
            val navBottom = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
            v.setPadding(sidePad, dp(14), sidePad, baseBottomPad + navBottom)
            insets
        }

        // Top drag pill
        val pill = View(this).apply {
            background = GradientDrawable().apply {
                setColor(chipStroke)
                cornerRadius = dp(3).toFloat()
            }
        }
        card.addView(
            pill,
            LinearLayout.LayoutParams(dp(40), dp(4)).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                bottomMargin = dp(14)
            },
        )

        // Header row: "Paid ₹120 to Test Cafe" + close button
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val titleText = buildString {
            append("Paid ")
            append(if (amountPaise > 0L) Wire.rupees(amountPaise) else "")
            if (payeeName != null) append(" to $payeeName")
        }.trim().ifEmpty { "Categorise payment" }

        val titleView = TextView(this).apply {
            text = titleText
            setTextColor(textPrimary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17.5f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
        }
        header.addView(titleView, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))

        val closeBtn = TextView(this).apply {
            text = "✕"
            setTextColor(textMuted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            minWidth = dp(40)
            minHeight = dp(40)
            gravity = Gravity.CENTER
            setOnClickListener { finish() }
        }
        header.addView(closeBtn, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        card.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        // Full-width horizontal "Always for [Payee]" toggle (default ON when counterparty metadata exists)
        val alwaysCheck: CheckBox? = if (payeeName != null && counterpartyRaw != null) {
            CheckBox(this).apply {
                text = "Always for $payeeName"
                isChecked = true
                setTextColor(textMuted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
                setPadding(dp(6), dp(6), dp(6), dp(6))
            }.also { cb ->
                card.addView(
                    cb,
                    LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                        topMargin = dp(8)
                    },
                )
            }
        } else {
            null
        }

        // Scrollable 2-column chip rows using MATCH_PARENT horizontal LinearLayouts (weight=1f per column)
        val rowsContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }
        val rows = QuickSheetLayout.chunkRows(categories)
        for (pair in rows) {
            val rowLayout = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            for (i in 0 until QuickSheetLayout.COLUMNS) {
                val cat = pair.getOrNull(i)
                val cellParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                    marginStart = if (i == 0) 0 else dp(5)
                    marginEnd = if (i == QuickSheetLayout.COLUMNS - 1) 0 else dp(5)
                    topMargin = dp(4)
                    bottomMargin = dp(4)
                }
                if (cat == null) {
                    rowLayout.addView(View(this), cellParams)
                    continue
                }
                val selected = cat.slug == currentSlug
                val chip = TextView(this).apply {
                    text = if (selected && isSuggested) "${cat.name} ★" else cat.name
                    setTextColor(if (selected) accentText else textPrimary)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                    typeface = if (selected) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
                    gravity = Gravity.CENTER_VERTICAL or Gravity.START
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    minHeight = dp(46)
                    setPadding(dp(14), dp(11), dp(14), dp(11))
                    background = GradientDrawable().apply {
                        setColor(if (selected) accentBg else chipBg)
                        setStroke(dp(1), if (selected) accentStroke else chipStroke)
                        cornerRadius = dp(12).toFloat()
                    }
                    setOnClickListener {
                        val scope = if (alwaysCheck?.isChecked == true) "merchant" else "txn"
                        if (notifId > 0) NotificationManagerCompat.from(this@QuickCategoriseActivity).cancel(notifId)
                        if (scope == "merchant") {
                            queue.upsertMerchantCategory(counterpartyRaw, payeeName, cat.slug, cat.name)
                        }
                        val attached = queue.recordQuickAction(
                            clientEventHash = eventHash,
                            action = ACTION_SET_CATEGORY,
                            category = cat.slug,
                            scope = scope,
                        )
                        queue.log("quick_action", "cat:${cat.slug}/$scope (${if (attached) "attached" else "queued"})")
                        Work.upload(this@QuickCategoriseActivity, "quick_action")
                        Toast.makeText(this@QuickCategoriseActivity, "Categorised as ${cat.name}", Toast.LENGTH_SHORT).show()
                        finish()
                    }
                }
                rowLayout.addView(chip, cellParams)
            }
            rowsContainer.addView(
                rowLayout,
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT),
            )
        }

        val scroll = ScrollView(this).apply {
            isFillViewport = true
            addView(rowsContainer, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        val maxScrollHeight = (resources.displayMetrics.heightPixels * 0.48f).toInt()
        card.addView(
            scroll,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, minOf(maxScrollHeight, dp(340))).apply {
                topMargin = dp(10)
            },
        )

        // Subtle full-width bottom "Ignore this payment" button
        val ignoreBtn = TextView(this).apply {
            text = "Ignore this payment"
            setTextColor(textMuted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            gravity = Gravity.CENTER
            minHeight = dp(46)
            setPadding(dp(14), dp(11), dp(14), dp(11))
            background = GradientDrawable().apply {
                setColor(Color.TRANSPARENT)
                setStroke(dp(1), chipStroke)
                cornerRadius = dp(12).toFloat()
            }
            setOnClickListener {
                if (notifId > 0) NotificationManagerCompat.from(this@QuickCategoriseActivity).cancel(notifId)
                val attached = queue.recordQuickAction(eventHash, NotificationActionReceiver.IGNORE)
                queue.log("quick_action", "ignore (${if (attached) "attached" else "queued"})")
                Work.upload(this@QuickCategoriseActivity, "quick_action")
                Toast.makeText(this@QuickCategoriseActivity, "Payment ignored", Toast.LENGTH_SHORT).show()
                finish()
            }
        }
        card.addView(
            ignoreBtn,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(10)
            },
        )

        setContentView(card)

        // Configure Dialog window AFTER setContentView() so AppCompat never resets width to WRAP_CONTENT.
        window?.apply {
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            setLayout(QuickSheetLayout.WINDOW_WIDTH, QuickSheetLayout.WINDOW_HEIGHT)
            setGravity(QuickSheetLayout.WINDOW_GRAVITY)
            addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
            setDimAmount(QuickSheetLayout.DIM_AMOUNT)
            attributes = attributes.apply {
                width = QuickSheetLayout.WINDOW_WIDTH
                height = QuickSheetLayout.WINDOW_HEIGHT
                gravity = QuickSheetLayout.WINDOW_GRAVITY
                horizontalMargin = 0f
            }
            decorView.setPadding(0, 0, 0, 0)
        }
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    companion object {
        const val ACTION_SET_CATEGORY = "set_category"
        const val EXTRA_EVENT_HASH = "flash_cat_event_hash"
        const val EXTRA_NOTIF_ID = "flash_cat_notif_id"
        const val EXTRA_AMOUNT_PAISE = "flash_cat_amount_paise"
        const val EXTRA_PAYEE_NAME = "flash_cat_payee_name"
        const val EXTRA_COUNTERPARTY_RAW = "flash_cat_counterparty_raw"
        const val EXTRA_CURRENT_CATEGORY = "flash_cat_current_category"
        const val EXTRA_IS_SUGGESTED = "flash_cat_is_suggested"
    }
}
