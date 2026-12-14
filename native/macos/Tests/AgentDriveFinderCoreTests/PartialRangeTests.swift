import XCTest
@testable import AgentDriveFinderCore

final class PartialRangeTests: XCTestCase {
    func testAlignedFetchCoversRequestedSpanWithBoundedLength() throws {
        XCTAssertEqual(
            try AlignedByteRange.covering(offset: 17, length: 19, alignment: 16, fileSize: 100),
            AlignedByteRange(offset: 16, length: 32)
        )
    }

    func testFetchRangeClampsAtEndOfFile() throws {
        XCTAssertEqual(
            try AlignedByteRange.covering(offset: 88, length: 12, alignment: 16, fileSize: 100),
            AlignedByteRange(offset: 80, length: 20)
        )
    }

    // macOS asks for whole pages, so the requested range of a small file or of a
    // file's last page runs past the end of the file. That must clamp, not fail.
    func testRequestedRangePastEndOfFileClampsToFileSize() throws {
        XCTAssertEqual(
            try AlignedByteRange.covering(offset: 0, length: 16_384, alignment: 4_096, fileSize: 667),
            AlignedByteRange(offset: 0, length: 667)
        )
        XCTAssertEqual(
            try AlignedByteRange.covering(offset: 16_384, length: 16_384, alignment: 4_096, fileSize: 32_425),
            AlignedByteRange(offset: 16_384, length: 16_041)
        )
        XCTAssertEqual(
            try AlignedByteRange.covering(offset: 9, length: 2, alignment: 1, fileSize: 10),
            AlignedByteRange(offset: 9, length: 1)
        )
        XCTAssertEqual(
            try AlignedByteRange.covering(offset: 0, length: Int64.max, alignment: 4_096, fileSize: 10),
            AlignedByteRange(offset: 0, length: 10)
        )
    }

    func testRejectsInvalidRequests() {
        XCTAssertThrowsError(try AlignedByteRange.covering(offset: -1, length: 1, alignment: 1, fileSize: 10))
        XCTAssertThrowsError(try AlignedByteRange.covering(offset: 11, length: 1, alignment: 1, fileSize: 10))
        XCTAssertThrowsError(try AlignedByteRange.covering(offset: 0, length: 0, alignment: 1, fileSize: 10))
        XCTAssertThrowsError(try AlignedByteRange.covering(offset: 0, length: 1, alignment: 0, fileSize: 10))
    }
}
