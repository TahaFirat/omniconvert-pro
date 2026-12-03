import Foundation
import UIKit
import StoreKit
import Capacitor

@objc(OmniBillingPlugin)
public class OmniBillingPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OmniBillingPlugin"
    public let jsName = "OmniBilling"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getProducts", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "purchaseProduct", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restorePurchases", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkActiveEntitlements", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showManageSubscriptions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestAppStoreReview", returnType: CAPPluginReturnPromise)
    ]

    private var updatesTask: Task<Void, Never>?
    private var cachedProducts: [String: Product] = [:]

    override public func load() {
        // StoreKit 2 transaction observer for renewals, Ask-to-Buy approvals, and revocations
        updatesTask = Task.detached { [weak self] in
            for await verification in Transaction.updates {
                if case .verified(let transaction) = verification {
                    await transaction.finish()
                    if let snapshot = await self?.computeCurrentEntitlements() {
                        await MainActor.run {
                            self?.notifyListeners("entitlementsUpdated", data: snapshot)
                        }
                    }
                }
            }
        }
    }

    deinit {
        updatesTask?.cancel()
    }

    /// Evaluates verified active StoreKit 2 entitlements (excluding revoked or expired transactions).
    private func computeCurrentEntitlements() async -> [String: Any] {
        var activeIds: [String] = []
        var isPro = false
        var isLifetime = false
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
                }
                if let exp = transaction.expirationDate {
                    let ms = exp.timeIntervalSince1970 * 1000.0
                    if ms > maxExpiresAtMs {
                        maxExpiresAtMs = ms
                    }
                }
            }
        }

        var payload: [String: Any] = [
            "isPro": isPro,
            "isLifetime": isLifetime,
            "activeProductIds": activeIds
        ]
        if maxExpiresAtMs > 0 && !isLifetime {
            payload["expiresAtMs"] = maxExpiresAtMs
        }
        return payload
    }

    /// Fetches live localized product metadata & displayPrice (TRY / USD / EUR) directly from App Store.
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
                let list: [[String: Any]] = products.map { p in
                    [
                        "id": p.id,
                        "displayName": p.displayName,
                        "displayPrice": p.displayPrice,
                        "description": p.description
                    ]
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
                        await transaction.finish()
                        var res: [String: Any] = [
                            "success": true,
                            "transactionId": String(transaction.id),
                            "productId": transaction.productID
                        ]
                        if let exp = transaction.expirationDate {
                            res["expiresAtMs"] = exp.timeIntervalSince1970 * 1000.0
                        }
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

    /// Silent launch-time & foreground entitlement sync (no Apple ID password prompt).
    @objc public func checkActiveEntitlements(_ call: CAPPluginCall) {
        Task { @MainActor in
            let snapshot = await self.computeCurrentEntitlements()
            call.resolve(snapshot)
        }
    }

    /// Native StoreKit 2 Restore Purchases (Subscriptions + Non-Consumable Lifetime).
    @objc public func restorePurchases(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                try await AppStore.sync()
                let snapshot = await self.computeCurrentEntitlements()
                var out = snapshot
                out["restoredProductIds"] = snapshot["activeProductIds"] ?? []
                call.resolve(out)
            } catch {
                call.reject("Satın alımlar geri yüklenemedi: \(error.localizedDescription)")
            }
        }
    }

    /// Opens Apple's native Manage Subscriptions sheet directly inside the app.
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
