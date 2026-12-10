import SwiftUI

// The system launch screen and the first SwiftUI frame use the same native scene.
struct LaunchCover: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> UIViewController {
        UIStoryboard(name:"LaunchScreen",bundle:.main).instantiateInitialViewController()!
    }
    func updateUIViewController(_ viewController: UIViewController, context: Context) {}
}
