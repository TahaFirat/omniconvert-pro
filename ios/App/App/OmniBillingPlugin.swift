import Foundation
import UIKit
import StoreKit
import Security
import Capacitor

private struct TokenVaultState: Codable {
    var tokenBalance: Int
    var freeQuotaUsed: Int
    var processedTransactionIds: [String]
    var updatedAtMs: Double
}

/// Crash-safe, reinstall-persistent iOS Keychain vault for Consumable Tokens & Free Export Quota.
/// Uses `kSecAttrAccessibleAfterFirstUnlock` so token balances survive app restarts, cache clears,
/// local data resets, app reinstalls, and encrypted iCloud/device transfers.
private actor OmniTokenVault {
    private let service = "com.omniconvert.app.tokenvault.v1"
    private let account = "wallet"
    private let defaultsKey = "com.omniconvert.app.tokenvault.backup.v1"
    private let maxTrackedTransactions = 2000

    private var cachedState: TokenVaultState?

    private static let tokenGrants: [String: Int] = [
        "com.omniconvert.tokens.15": 15,
        "com.omniconvert.tokens.50": 50
    ]

    static func tokenGrant(for productId: String) -> Int {
        return tokenGrants[productId] ?? 0
    }

    private func readKeychainData() -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: kCFBooleanTrue as Any,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecSuccess, let data = result as? Data {
            return data
        }
        return nil
    }

    @discardableResult
    private func writeKeychainData(_ data: Data) -> Bool {
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let attributesToUpdate: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock
        ]
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attributesToUpdate as CFDictionary)
        if updateStatus == errSecSuccess {
            return true
        }
        var addQuery = baseQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        return addStatus == errSecSuccess
    }

    private func loadState() -> TokenVaultState {
        if let cached = cachedState {
            return cached
        }
        let decoder = JSONDecoder()
        if let kcData = readKeychainData(),
           let decoded = try? decoder.decode(TokenVaultState.self, from: kcData) {
            cachedState = decoded
            return decoded
        }
        if let udData = UserDefaults.standard.data(forKey: defaultsKey),
           let decoded = try? decoder.decode(TokenVaultState.self, from: udData) {
            cachedState = decoded
            _ = writeKeychainData(udData)
            return decoded
        }
        let fresh = TokenVaultState(
            tokenBalance: 0,
            freeQuotaUsed: 0,
            processedTransactionIds: [],
            updatedAtMs: Date().timeIntervalSince1970 * 1000.0
        )
        cachedState = fresh
        return fresh
    }

    private func persist(_ state: TokenVaultState) -> Bool {
        var next = state
        next.updatedAtMs = Date().timeIntervalSince1970 * 1000.0
        if next.processedTransactionIds.count > maxTrackedTransactions {
            next.processedTransactionIds = Array(next.processedTransactionIds.suffix(maxTrackedTransactions))
        }
        cachedState = next
        guard let encoded = try? JSONEncoder().encode(next) else {
            return false
        }
        UserDefaults.standard.set(encoded, forKey: defaultsKey)
        return writeKeychainData(encoded)
    }

    func snapshot() -> TokenVaultState {
        return loadState()
    }

    /// Idempotently credits a verified StoreKit 2 consumable transaction BEFORE finishing it.
    func creditConsumableIfNeeded(transactionId: String, productId: String) -> (creditedTokens: Int, persisted: Bool, state: TokenVaultState) {
        var state = loadState()
        let grant = OmniTokenVault.tokenGrant(for: productId)
        guard grant > 0 else {
            return (0, true, state)
        }
        if state.processedTransactionIds.contains(transactionId) {
            return (0, true, state)
        }
        state.tokenBalance += grant
        state.processedTransactionIds.append(transactionId)
        let ok = persist(state)
        return (grant, ok, state)
    }

    /// Atomically reserves free export right(s) and/or tokens for `amount` exports.
    /// Supports combining the 1 free right with tokens (e.g. 2-file ZIP = 1 free right + 1 token).
    func consumeQuota(amount: Int, freeLimit: Int) -> (allowed: Bool, freeUsed: Int, tokensSpent: Int, state: TokenVaultState) {
        var state = loadState()
        let needed = max(1, amount)
        let freeAvailable = max(0, freeLimit - state.freeQuotaUsed)
        let useFree = min(freeAvailable, needed)
        let tokensNeeded = needed - useFree
        if state.tokenBalance >= tokensNeeded {
            state.freeQuotaUsed += useFree
            state.tokenBalance -= tokensNeeded
            _ = persist(state)
            return (true, useFree, tokensNeeded, state)
        }
        return (false, 0, 0, state)
    }

    /// Refunds reserved free right(s) and/or tokens if an export/save operation fails unexpectedly.
    func refundQuota(freeUsed: Int, tokensSpent: Int) -> TokenVaultState {
        var state = loadState()
        var changed = false
        if freeUsed > 0 {
            state.freeQuotaUsed = max(0, state.freeQuotaUsed - freeUsed)
            changed = true
        }
        if tokensSpent > 0 {
            state.tokenBalance += tokensSpent
            changed = true
        }
        if changed {
            _ = persist(state)
        }
        return state
    }
}

@objc(OmniBillingPlugin)
public class OmniBillingPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OmniBillingPlugin"
    public let jsName = "OmniBilling"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getProducts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "purchaseProduct", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restorePurchases", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkActiveEntitlements", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumeQuota", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "refundQuota", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showManageSubscriptions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestAppStoreReview", returnType: CAPPluginReturnPromise)
    ]

    private let tokenVault = OmniTokenVault()
    private var updatesTask: Task<Void, Never>?
    private var cachedProducts: [String: Product] = [:]

    override public func load() {
        // 1. Sweep unfinished transactions from any prior crash + listen for Transaction.updates
        // (Ask-to-Buy approvals, interrupted consumable deliveries, and Lifetime/legacy updates).
        updatesTask = Task.detached { [weak self] in
            guard let self = self else { return }

            for await verification in Transaction.unfinished {
                if case .verified(let transaction) = verification {
                    await self.processAndFinishVerifiedTransaction(transaction)
                }
            }

            for await verification in Transaction.updates {
                if case .verified(let transaction) = verification {
                    await self.processAndFinishVerifiedTransaction(transaction)
                }
            }
        }
    }

    deinit {
        updatesTask?.cancel()
    }

    /// Atomically credits consumable tokens into Keychain BEFORE finishing the StoreKit 2 transaction,
    /// then notifies JS with the authoritative updated snapshot.
    private func processAndFinishVerifiedTransaction(_ transaction: Transaction) async {
        let txId = String(transaction.id)
        let grant = OmniTokenVault.tokenGrant(for: transaction.productID)
        if grant > 0 {
            let result = await tokenVault.creditConsumableIfNeeded(
                transactionId: txId,
                productId: transaction.productID
            )
            // Only finish the consumable transaction after persistence succeeded so tokens can NEVER be lost
            if result.persisted {
                await transaction.finish()
            }
        } else {
            await transaction.finish()
        }

        let snapshot = await computeCurrentEntitlements()
        await MainActor.run {
            self.notifyListeners("entitlementsUpdated", data: snapshot)
        }
    }

    /// Evaluates verified active StoreKit 2 entitlements (Lifetime + any grandfathered legacy subscriptions)
    /// merged with the Keychain-backed TokenVault balance & free export right.
    private func computeCurrentEntitlements() async -> [String: Any] {
        var activeIds: [String] = []
        var isPro = false
        var isLifetime = false
        var hasLegacySubscription = false
        var maxExpiresAtMs: Double = 0
        let now = Date()

        for await verification in Transaction.currentEntitlements {
            if case .verified(let transaction) = verification {
                if transaction.revocationDate != nil {
                    continue
                }
                if let exp = transaction.expirationDate, exp <= now {
                    continue
                }
                activeIds.append(transaction.productID)
                if transaction.productID.contains(".pro.") {
                    isPro = true
                }
                if transaction.productID.hasSuffix(".lifetime") {
                    isLifetime = true
                } else if transaction.productID.hasSuffix(".monthly") || transaction.productID.hasSuffix(".yearly") {
                    hasLegacySubscription = true
                }
                if let exp = transaction.expirationDate {
                    let ms = exp.timeIntervalSince1970 * 1000.0
                    if ms > maxExpiresAtMs {
                        maxExpiresAtMs = ms
                    }
                }
            }
        }

        let vaultState = await tokenVault.snapshot()
        let activeSub = hasLegacySubscription && !isLifetime
        var payload: [String: Any] = [
            "isPro": isPro || isLifetime,
            "isLifetime": isLifetime,
            "hasActiveSubscription": activeSub,
            "hasLegacySubscription": activeSub,
            "tokenBalance": vaultState.tokenBalance,
            "freeQuotaUsed": vaultState.freeQuotaUsed,
            "activeProductIds": activeIds
        ]
        if maxExpiresAtMs > 0 && !isLifetime {
            payload["expiresAtMs"] = maxExpiresAtMs
        }
        return payload
    }

    /// Fetches live localized product metadata, displayPrice & StoreKit 2 intro offer eligibility from App Store.
    @objc public func getProducts(_ call: CAPPluginCall) {
        let productIds = call.getArray("productIds", String.self) ?? []
        guard !productIds.isEmpty else {
            call.resolve(["products": []])
            return
        }

        Task { @MainActor in
            do {
                let products = try await fetchProductsWithRetry(ids: productIds)
                for p in products {
                    self.cachedProducts[p.id] = p
                }
                var list: [[String: Any]] = []
                for p in products {
                    var hasFreeTrial = false
                    var freeTrialDays = 0
                    var isEligibleForIntroOffer = false
                    if let sub = p.subscription, let intro = sub.introductoryOffer, intro.paymentMode == .freeTrial {
                        hasFreeTrial = true
                        switch intro.period.unit {
                        case .day:
                            freeTrialDays = intro.period.value
                        case .week:
                            freeTrialDays = intro.period.value * 7
                        case .month:
                            freeTrialDays = intro.period.value * 30
                        case .year:
                            freeTrialDays = intro.period.value * 365
                        @unknown default:
                            freeTrialDays = 3
                        }
                        isEligibleForIntroOffer = await sub.isEligibleForIntroOffer
                    }
                    list.append([
                        "id": p.id,
                        "displayName": p.displayName,
                        "displayPrice": p.displayPrice,
                        "description": p.description,
                        "hasFreeTrial": hasFreeTrial,
                        "freeTrialDays": freeTrialDays,
                        "isEligibleForIntroOffer": isEligibleForIntroOffer
                    ])
                }
                call.resolve(["products": list])
            } catch {
                call.reject("App Store ürünleri alınamadı: \(error.localizedDescription)")
            }
        }
    }

    /// Native StoreKit 2 In-App Purchase anchored to active UIViewController / UIWindowScene (iOS 17/18/26 safe!).
    @objc public func purchaseProduct(_ call: CAPPluginCall) {
        guard let productId = call.getString("productId"), !productId.isEmpty else {
            call.reject("Missing productId")
            return
        }

        Task { @MainActor in
            guard AppStore.canMakePayments else {
                call.reject("Bu cihazda App Store satın alımları kısıtlanmış (Ekran Süresi / Kısıtlamalar).")
                return
            }

            do {
                var product = self.cachedProducts[productId]
                if product == nil {
                    let fetched = try await fetchProductsWithRetry(ids: [productId])
                    product = fetched.first
                    if let p = product {
                        self.cachedProducts[p.id] = p
                    }
                }

                guard let targetProduct = product else {
                    call.reject("App Store ürünü henüz hazır değil veya bağlantı kurulamadı. Lütfen birkaç dakika sonra tekrar deneyin.")
                    return
                }

                let result: Product.PurchaseResult
                if #available(iOS 18.2, *), let vc = self.bridge?.viewController {
                    result = try await targetProduct.purchase(confirmIn: vc)
                } else if #available(iOS 17.0, *),
                          let scene = self.bridge?.viewController?.view.window?.windowScene
                            ?? UIApplication.shared.connectedScenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene {
                    result = try await targetProduct.purchase(confirmIn: scene)
                } else {
                    result = try await targetProduct.purchase()
                }

                switch result {
                case .success(let verification):
                    switch verification {
                    case .verified(let transaction):
                        let txId = String(transaction.id)
                        let grant = OmniTokenVault.tokenGrant(for: transaction.productID)
                        var creditedTokens = 0
                        if grant > 0 {
                            let vaultRes = await self.tokenVault.creditConsumableIfNeeded(
                                transactionId: txId,
                                productId: transaction.productID
                            )
                            creditedTokens = vaultRes.creditedTokens
                            if vaultRes.persisted {
                                await transaction.finish()
                            }
                        } else {
                            await transaction.finish()
                        }

                        let snapshot = await self.computeCurrentEntitlements()
                        var res: [String: Any] = [
                            "success": true,
                            "transactionId": txId,
                            "productId": transaction.productID,
                            "creditedTokens": creditedTokens,
                            "tokenBalance": snapshot["tokenBalance"] ?? 0,
                            "freeQuotaUsed": snapshot["freeQuotaUsed"] ?? 0,
                            "isPro": snapshot["isPro"] ?? false,
                            "isLifetime": snapshot["isLifetime"] ?? false,
                            "hasActiveSubscription": snapshot["hasActiveSubscription"] ?? false
                        ]
                        if let exp = transaction.expirationDate {
                            res["expiresAtMs"] = exp.timeIntervalSince1970 * 1000.0
                        }
                        self.notifyListeners("entitlementsUpdated", data: snapshot)
                        call.resolve(res)
                    case .unverified(_, let error):
                        call.reject("Satın alma doğrulanamadı: \(error.localizedDescription)")
                    }
                case .userCancelled:
                    call.resolve([
                        "success": false,
                        "cancelled": true,
                        "productId": productId
                    ])
                case .pending:
                    call.resolve([
                        "success": false,
                        "pending": true,
                        "productId": productId
                    ])
                @unknown default:
                    call.resolve([
                        "success": false,
                        "productId": productId
                    ])
                }
            } catch StoreKitError.networkError(_) {
                call.reject("App Store sunucusuna bağlanılamadı. İnternet bağlantınızı kontrol edip tekrar deneyin.")
            } catch StoreKitError.userCancelled {
                call.resolve([
                    "success": false,
                    "cancelled": true,
                    "productId": productId
                ])
            } catch {
                call.reject("Satın alma tamamlanamadı: \(error.localizedDescription)")
            }
        }
    }

    /// Silent launch-time & foreground entitlement + Keychain wallet sync.
    @objc public func checkActiveEntitlements(_ call: CAPPluginCall) {
        Task { @MainActor in
            let snapshot = await self.computeCurrentEntitlements()
            call.resolve(snapshot)
        }
    }

    /// Atomically reserves free right and/or tokens from the Keychain vault.
    @objc public func consumeQuota(_ call: CAPPluginCall) {
        let amount = max(1, call.getInt("amount") ?? 1)
        let freeLimit = max(0, call.getInt("freeLimit") ?? 0)
        Task { @MainActor in
            let current = await self.computeCurrentEntitlements()
            if (current["isPro"] as? Bool) == true || (current["isLifetime"] as? Bool) == true {
                call.resolve([
                    "allowed": true,
                    "freeUsed": 0,
                    "tokensSpent": 0,
                    "tokenBalance": current["tokenBalance"] ?? 0,
                    "freeQuotaUsed": current["freeQuotaUsed"] ?? 0
                ])
                return
            }
            let res = await self.tokenVault.consumeQuota(amount: amount, freeLimit: freeLimit)
            call.resolve([
                "allowed": res.allowed,
                "freeUsed": res.freeUsed,
                "tokensSpent": res.tokensSpent,
                "tokenBalance": res.state.tokenBalance,
                "freeQuotaUsed": res.state.freeQuotaUsed
            ])
        }
    }

    /// Refunds reserved free right(s) and/or tokens if an export/save operation fails unexpectedly.
    @objc public func refundQuota(_ call: CAPPluginCall) {
        let freeUsed = max(0, call.getInt("freeUsed") ?? 0)
        let tokensSpent = max(0, call.getInt("tokensSpent") ?? 0)
        Task { @MainActor in
            let state = await self.tokenVault.refundQuota(freeUsed: freeUsed, tokensSpent: tokensSpent)
            call.resolve([
                "tokenBalance": state.tokenBalance,
                "freeQuotaUsed": state.freeQuotaUsed
            ])
        }
    }

    /// Native StoreKit 2 Restore Purchases (Non-Consumable Lifetime + any legacy subscriptions).
    @objc public func restorePurchases(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                try await AppStore.sync()
                let snapshot = await self.computeCurrentEntitlements()
                var out = snapshot
                out["restoredProductIds"] = snapshot["activeProductIds"] ?? []
                self.notifyListeners("entitlementsUpdated", data: snapshot)
                call.resolve(out)
            } catch {
                call.reject("Satın alımlar geri yüklenemedi: \(error.localizedDescription)")
            }
        }
    }

    /// Opens Apple's native Manage Subscriptions sheet (only shown for grandfathered v1.4.0 subscribers).
    @objc public func showManageSubscriptions(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let scene = self.bridge?.viewController?.view.window?.windowScene
                ?? UIApplication.shared.connectedScenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene else {
                call.resolve(["presented": false])
                return
            }
            do {
                try await AppStore.showManageSubscriptions(in: scene)
                let snapshot = await self.computeCurrentEntitlements()
                self.notifyListeners("entitlementsUpdated", data: snapshot)
                call.resolve(["presented": true])
            } catch {
                call.reject("Abonelik yönetim ekranı açılamadı: \(error.localizedDescription)")
            }
        }
    }

    /// Native App Store Review Prompt (called only after 3rd successful on-device conversion).
    @objc public func requestAppStoreReview(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let scene = UIApplication.shared.connectedScenes
                .first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene {
                AppStore.requestReview(in: scene)
                call.resolve(["presented": true])
            } else {
                call.resolve(["presented": false])
            }
        }
    }

    private func fetchProductsWithRetry(ids: [String]) async throws -> [Product] {
        let first = try await Product.products(for: ids)
        if !first.isEmpty {
            return first
        }
        try? await Task.sleep(nanoseconds: 500_000_000)
        return try await Product.products(for: ids)
    }
}
