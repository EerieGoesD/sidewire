package com.eeriegoesd.sidewire.huawei

import android.app.Activity
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.huawei.hms.api.ConnectionResult
import com.huawei.hms.api.HuaweiApiAvailability
import com.huawei.hms.iap.Iap
import com.huawei.hms.iap.IapApiException
import com.huawei.hms.iap.entity.InAppPurchaseData
import com.huawei.hms.iap.entity.OrderStatusCode
import com.huawei.hms.iap.entity.OwnedPurchasesReq
import com.huawei.hms.iap.entity.ProductInfoReq
import com.huawei.hms.iap.entity.PurchaseIntentReq
import com.huawei.hms.iap.entity.StartIapActivityReq
import com.huawei.hms.support.api.client.Status
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

// The Remote subscription (monthly or yearly) to buy.
@InvokeArg
class BuyRemoteArgs {
  var productId: String = ""
}

// HUAWEI IAP for the AppGallery build: the one-time unlock after the 7-day
// trial, and the Remote subscription, monthly or yearly. Called from Rust (src-tauri/src/licensing.rs, mod huawei), which
// keeps the trial and the cache exactly as for Google Play. Written from
// Huawei's "Purchase Implementation" and "(Mandatory) Verifying
// InAppPurchaseData" guides.
@TauriPlugin
class HuaweiIapPlugin(private val activity: Activity) : Plugin(activity) {

  // The purchase waiting for Huawei's screens to close. One at a time.
  private var pending: Invoke? = null
  // What that purchase is for: the unlock, or one of the Remote plans.
  private var buying: String = UNLOCK_ID
  private val buyingType: Int get() = if (buying == UNLOCK_ID) NON_CONSUMABLE else SUBSCRIPTION
  // Huawei hands back either a PendingIntent or an Intent to open its
  // sign-in and checkout screens; both come back here.
  private var step: ((ActivityResult) -> Unit)? = null
  private val senderLauncher: ActivityResultLauncher<IntentSenderRequest> =
    (activity as ComponentActivity).activityResultRegistry.register(
      "huawei-iap-sender", ActivityResultContracts.StartIntentSenderForResult()
    ) { result -> takeStep(result) }
  private val intentLauncher: ActivityResultLauncher<android.content.Intent> =
    (activity as ComponentActivity).activityResultRegistry.register(
      "huawei-iap-intent", ActivityResultContracts.StartActivityForResult()
    ) { result -> takeStep(result) }

  private fun client() = Iap.getIapClient(activity)

  // HMS Core on the phone. Without it every IAP call opens Huawei's "may not
  // work properly without HMS Core" notice: three on every open. The quiet
  // checks (product, owned) stop here instead; Buy still goes through, so a
  // tap on it shows Huawei's notice once.
  private fun hmsReady(): Boolean =
    HuaweiApiAvailability.getInstance().isHuaweiMobileServicesAvailable(activity) ==
      ConnectionResult.SUCCESS

  // The unlock's price as AppGallery formats it for this HUAWEI ID's country,
  // and whether AppGallery knows the product at all.
  @Command
  fun product(invoke: Invoke) {
    if (!hmsReady()) {
      invoke.reject(NO_HMS)
      return
    }
    val req = ProductInfoReq()
    req.setPriceType(NON_CONSUMABLE)
    req.setProductIds(listOf(UNLOCK_ID))
    client().obtainProductInfo(req)
      .addOnSuccessListener { result ->
        val p = result.productInfoList?.firstOrNull { it.productId == UNLOCK_ID }
        val out = JSObject()
        out.put("known", p != null)
        out.put("price", p?.price ?: "")
        invoke.resolve(out)
      }
      .addOnFailureListener { e -> invoke.reject(describe(e)) }
  }

  // Whether this HUAWEI ID owns the unlock. Never opens a screen: with no
  // HUAWEI ID signed in it fails, and Rust treats that as offline.
  @Command
  fun owned(invoke: Invoke) {
    if (!hmsReady()) {
      invoke.reject(NO_HMS)
      return
    }
    queryOwned(
      { owned -> invoke.resolve(JSObject().apply { put("owned", owned) }) },
      { err -> invoke.reject(err) }
    )
  }

  // The two Remote plans as AppGallery prices them for this HUAWEI ID's
  // country. A plan AppGallery does not know is left out, never made up.
  @Command
  fun remoteProducts(invoke: Invoke) {
    if (!hmsReady()) {
      invoke.reject(NO_HMS)
      return
    }
    val req = ProductInfoReq()
    req.setPriceType(SUBSCRIPTION)
    req.setProductIds(REMOTE_IDS)
    client().obtainProductInfo(req)
      .addOnSuccessListener { result ->
        val out = JSObject()
        result.productInfoList?.forEach { p ->
          val plan = JSObject()
          plan.put("price", p.price ?: "")
          plan.put("micros", p.microsPrice)
          if (p.productId == REMOTE_MONTHLY) out.put("monthly", plan)
          if (p.productId == REMOTE_YEARLY) out.put("yearly", plan)
        }
        invoke.resolve(out)
      }
      .addOnFailureListener { e -> invoke.reject(describe(e)) }
  }

  // The running Remote subscription, with Huawei's signed record of it: the
  // relay checks that signature itself before it opens a Remote room.
  @Command
  fun remoteOwned(invoke: Invoke) {
    if (!hmsReady()) {
      invoke.reject(NO_HMS)
      return
    }
    queryRemote({ found -> invoke.resolve(found) }, { err -> invoke.reject(err) })
  }

  @Command
  fun buyRemote(invoke: Invoke) {
    val id = invoke.parseArgs(BuyRemoteArgs::class.java).productId
    if (id !in REMOTE_IDS) {
      invoke.reject("Unknown plan.")
      return
    }
    startBuying(invoke, id)
  }

  // Huawei's own page for this app's subscriptions: cancel, change, renew.
  @Command
  fun manageRemote(invoke: Invoke) {
    val req = StartIapActivityReq()
    req.setType(StartIapActivityReq.TYPE_SUBSCRIBE_MANAGER_ACTIVITY)
    client().startIapActivity(req)
      .addOnSuccessListener { result ->
        result?.startActivity(activity)
        invoke.resolve()
      }
      .addOnFailureListener { e -> invoke.reject(describe(e)) }
  }

  // Opens Huawei's checkout. Signs in first if no HUAWEI ID is signed in.
  @Command
  fun buy(invoke: Invoke) = startBuying(invoke, UNLOCK_ID)

  private fun startBuying(invoke: Invoke, id: String) {
    if (pending != null) {
      invoke.reject("A purchase is already open.")
      return
    }
    pending = invoke
    buying = id
    client().isEnvReady
      .addOnSuccessListener { checkout() }
      .addOnFailureListener { e ->
        val status = (e as? IapApiException)?.status
        if (status != null && status.statusCode == OrderStatusCode.ORDER_HWID_NOT_LOGIN && status.hasResolution()) {
          // After the sign-in screen, ask again: success means signed in.
          open(status) {
            client().isEnvReady
              .addOnSuccessListener { checkout() }
              .addOnFailureListener { e2 -> finish(null, describe(e2)) }
          }
        } else {
          finish(null, describe(e))
        }
      }
  }

  private fun checkout() {
    val req = PurchaseIntentReq()
    req.setProductId(buying)
    req.setPriceType(buyingType)
    client().createPurchaseIntent(req)
      .addOnSuccessListener { result ->
        val status = result.status
        if (status != null && status.hasResolution()) {
          open(status) { done -> checkoutClosed(done) }
        } else {
          finish(null, "Can't open the AppGallery checkout.")
        }
      }
      .addOnFailureListener { e ->
        // Bought before (on this HUAWEI ID): read it back instead.
        if ((e as? IapApiException)?.statusCode == OrderStatusCode.ORDER_PRODUCT_OWNED) {
          queryBought({ owned -> finish(owned, null) }, { err -> finish(null, err) })
        } else {
          finish(null, describe(e))
        }
      }
  }

  private fun checkoutClosed(done: ActivityResult) {
    val data = done.data
    if (data == null) {
      finish(null, CANCELED)
      return
    }
    val info = client().parsePurchaseResultInfoFromIntent(data)
    when (info.returnCode) {
      OrderStatusCode.ORDER_STATE_SUCCESS -> {
        val owned = buying == UNLOCK_ID && isUnlock(info.inAppPurchaseData, info.inAppDataSignature, info.signatureAlgorithm)
        if (owned) finish(true, null)
        // The answer did not check out: ask AppGallery for the record itself.
        else queryBought({ o -> finish(o, null) }, { err -> finish(null, err) })
      }
      OrderStatusCode.ORDER_STATE_CANCEL -> finish(null, CANCELED)
      // Huawei: on these, check whether the purchase went through anyway.
      OrderStatusCode.ORDER_PRODUCT_OWNED,
      OrderStatusCode.ORDER_STATE_FAILED,
      OrderStatusCode.ORDER_STATE_DEFAULT_CODE ->
        queryBought({ o -> if (o) finish(true, null) else finish(null, "iap:${info.returnCode}") }, { err -> finish(null, err) })
      else -> finish(null, "iap:${info.returnCode}")
    }
  }

  private fun finish(owned: Boolean?, error: String?) {
    val invoke = pending ?: return
    pending = null
    if (owned != null) invoke.resolve(JSObject().apply { put("owned", owned) })
    else invoke.reject(error ?: "iap:unknown")
  }

  private fun open(status: Status, then: (ActivityResult) -> Unit) {
    step = then
    try {
      val sender = status.resolution
      val intent = status.resolutionIntent
      when {
        sender != null -> senderLauncher.launch(IntentSenderRequest.Builder(sender).build())
        intent != null -> intentLauncher.launch(intent)
        else -> {
          step = null
          finish(null, "Can't open the AppGallery screen.")
        }
      }
    } catch (e: Exception) {
      step = null
      finish(null, describe(e))
    }
  }

  private fun takeStep(result: ActivityResult) {
    val next = step ?: return
    step = null
    next(result)
  }

  // Whether what is being bought is there: the unlock, or a running plan.
  private fun queryBought(done: (Boolean) -> Unit, failed: (String) -> Unit) {
    if (buying == UNLOCK_ID) queryOwned(done, failed)
    else queryRemote({ found -> done(found.getBoolean("owned")) }, failed)
  }

  private fun queryRemote(done: (JSObject) -> Unit, failed: (String) -> Unit) {
    val req = OwnedPurchasesReq()
    req.setPriceType(SUBSCRIPTION)
    client().obtainOwnedPurchases(req)
      .addOnSuccessListener { result ->
        val data = result.inAppPurchaseDataList ?: emptyList()
        val signs = result.inAppSignature ?: emptyList()
        val at = data.indices.firstOrNull { i -> isRemote(data[i], signs.getOrNull(i), result.signatureAlgorithm) }
        val out = JSObject()
        out.put("owned", at != null)
        if (at != null) {
          out.put("data", data[at])
          out.put("signature", signs[at])
          out.put("algorithm", result.signatureAlgorithm ?: "")
        }
        done(out)
      }
      .addOnFailureListener { e -> failed(describe(e)) }
  }

  // Signed by Huawei for this app, one of the two plans, and running now.
  private fun isRemote(data: String?, sign: String?, algorithm: String?): Boolean {
    if (data.isNullOrEmpty() || sign.isNullOrEmpty()) return false
    if (!verify(data, sign, algorithm)) return false
    return try {
      val p = InAppPurchaseData(data)
      p.productId in REMOTE_IDS && p.isSubValid
    } catch (e: Exception) {
      false
    }
  }

  private fun queryOwned(done: (Boolean) -> Unit, failed: (String) -> Unit) {
    val req = OwnedPurchasesReq()
    req.setPriceType(NON_CONSUMABLE)
    client().obtainOwnedPurchases(req)
      .addOnSuccessListener { result ->
        val data = result.inAppPurchaseDataList ?: emptyList()
        val signs = result.inAppSignature ?: emptyList()
        val owned = data.indices.any { i ->
          isUnlock(data[i], signs.getOrNull(i), result.signatureAlgorithm)
        }
        done(owned)
      }
      .addOnFailureListener { e -> failed(describe(e)) }
  }

  // Huawei's mandatory check: the record is signed with this app's IAP public
  // key, it is the unlock, and it is paid. Price and currency are not
  // compared: a price changed after someone bought must not lock them out.
  private fun isUnlock(data: String?, sign: String?, algorithm: String?): Boolean {
    if (data.isNullOrEmpty() || sign.isNullOrEmpty()) return false
    if (!verify(data, sign, algorithm)) return false
    return try {
      val p = InAppPurchaseData(data)
      p.productId == UNLOCK_ID && p.purchaseState == InAppPurchaseData.PurchaseState.PURCHASED
    } catch (e: Exception) {
      false
    }
  }

  private fun verify(content: String, sign: String, algorithm: String?): Boolean {
    return try {
      val key = KeyFactory.getInstance("RSA")
        .generatePublic(X509EncodedKeySpec(Base64.decode(BuildConfig.IAP_PUBLIC_KEY, Base64.DEFAULT)))
      val sig = Signature.getInstance(if (algorithm.isNullOrEmpty()) "SHA256WithRSA" else algorithm)
      sig.initVerify(key)
      sig.update(content.toByteArray(Charsets.UTF_8))
      sig.verify(Base64.decode(sign, Base64.DEFAULT))
    } catch (e: Exception) {
      false
    }
  }

  private fun describe(e: Exception): String {
    return when (e) {
      is IapApiException ->
        if (e.statusCode == OrderStatusCode.ORDER_STATE_CANCEL) CANCELED else "iap:${e.statusCode}"
      else -> e.message ?: e.toString()
    }
  }

  companion object {
    // Must match the product ID created in AppGallery Connect exactly, and
    // UNLOCK_ID in licensing.rs.
    private const val UNLOCK_ID = "com.eeriegoesd.sidewire.unlock"
    // Huawei's priceType: 0 consumable, 1 non-consumable, 2 subscription.
    private const val NON_CONSUMABLE = 1
    private const val SUBSCRIPTION = 2
    // The same two IDs are in App.tsx and in relay-worker/src/index.js.
    private const val REMOTE_MONTHLY = "com.eeriegoesd.sidewire.remote.monthly"
    private const val REMOTE_YEARLY = "com.eeriegoesd.sidewire.remote.yearly"
    private val REMOTE_IDS = listOf(REMOTE_MONTHLY, REMOTE_YEARLY)
    // The page treats any error with "cancel" in it as the user backing out.
    private const val CANCELED = "Purchase canceled."
    private const val NO_HMS = "HMS Core is not installed."
  }
}
