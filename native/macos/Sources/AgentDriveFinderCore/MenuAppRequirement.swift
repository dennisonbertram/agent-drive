import Foundation

/// The code requirement the Finder helper checks before it opens the embedded menu bar app:
/// the menu app's bundle ID, signed by Apple-issued certificates for the helper's own team.
public enum MenuAppRequirement {
    public static let bundleIdentifier = "xyz.agentdrive.finder.menu"
    public static let relativePath = "Contents/Library/LoginItems/Agent Drive Menu.app"

    /// Nil when the helper has no valid team ID (unsigned or ad-hoc builds), so nothing is opened.
    public static func requirement(teamIdentifier: String?) -> String? {
        guard let team = teamIdentifier, team.count == 10,
              team.unicodeScalars.allSatisfy({ ("A"..."Z").contains($0) || ("0"..."9").contains($0) })
        else { return nil }
        return "identifier \"\(bundleIdentifier)\" and anchor apple generic and certificate leaf[subject.OU] = \"\(team)\""
    }
}
