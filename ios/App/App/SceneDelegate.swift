import UIKit
import Capacitor
#if BLINKER_IOS_PUSH_QA
import UserNotifications
#endif

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = CAPBridgeViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)

        #if BLINKER_IOS_PUSH_QA
        // Scene launches may deliver the tap before the JS listeners exist.
        // The Capacitor push handler retains actions until consumption.
        if let response = connectionOptions.notificationResponse,
           response.notification.request.trigger is UNPushNotificationTrigger,
           let bridgeController = window?.rootViewController as? CAPBridgeViewController {
            bridgeController.loadViewIfNeeded()
            bridgeController.bridge?.notificationRouter.pushNotificationHandler?.didReceive(response: response)
        }
        #endif
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
