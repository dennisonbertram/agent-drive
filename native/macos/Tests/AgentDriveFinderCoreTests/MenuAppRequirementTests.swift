import XCTest
@testable import AgentDriveFinderCore

final class MenuAppRequirementTests: XCTestCase {
    func testRequirementPinsBundleIdAndTeam() {
        XCTAssertEqual(
            MenuAppRequirement.requirement(teamIdentifier: "ABCDE12345"),
            #"identifier "xyz.agentdrive.finder.menu" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345""#
        )
    }

    func testNoRequirementWithoutAValidTeam() {
        XCTAssertNil(MenuAppRequirement.requirement(teamIdentifier: nil))
        XCTAssertNil(MenuAppRequirement.requirement(teamIdentifier: ""))
        XCTAssertNil(MenuAppRequirement.requirement(teamIdentifier: "abcde12345"))
        XCTAssertNil(MenuAppRequirement.requirement(teamIdentifier: #"X" or anchor"#))
        XCTAssertNil(MenuAppRequirement.requirement(teamIdentifier: "ABCDE123456"))
    }
}
