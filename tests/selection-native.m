#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <assert.h>

// These AX handles only identify nodes in the fixture. No application is queried.
static AXUIElementRef app, editor, document;
static NSDictionary *editorAttributes, *documentAttributes;
static int rangeReads;

static AXError readFixture(AXUIElementRef element, CFStringRef key, CFTypeRef *out) {
    assert(!CFEqual(key, kAXValueAttribute) && !CFEqual(key, kAXChildrenAttribute));
    if (element == app && CFEqual(key, kAXFocusedUIElementAttribute)) {
        *out = CFRetain(editor);
        return kAXErrorSuccess;
    }
    NSDictionary *attributes = element == editor ? editorAttributes : documentAttributes;
    id value = attributes[(__bridge NSString *)key];
    if (!value) return kAXErrorAttributeUnsupported;
    *out = CFBridgingRetain(value);
    return kAXErrorSuccess;
}

static AXError readFixtureRange(AXUIElementRef element, CFStringRef key, CFTypeRef range, CFTypeRef *out) {
    rangeReads++;
    if (element == editor) {
        assert(CFEqual(key, kAXStringForRangeParameterizedAttribute));
        assert(range == (__bridge CFTypeRef)editorAttributes[@"AXSelectedTextRange"]);
    } else {
        assert(element == document && CFEqual(key, CFSTR("AXStringForTextMarkerRange")));
        assert(range == (__bridge CFTypeRef)documentAttributes[@"AXSelectedTextMarkerRange"]);
    }
    *out = CFRetain(CFSTR("text"));
    return kAXErrorSuccess;
}

#define AXUIElementCopyAttributeValue readFixture
#define AXUIElementCopyParameterizedAttributeValue readFixtureRange
#define AXUIElementSetMessagingTimeout(element, timeout) ((void)0)
#define main helperEntry
#include "../native/read-selection.m"
#undef main

static id selectionRange(CFIndex length) {
    CFRange bounds = CFRangeMake(3, length);
    return CFBridgingRelease(AXValueCreate(kAXValueCFRangeType, &bounds));
}

int main(void) {
    @autoreleasepool {
        app = AXUIElementCreateApplication(1);
        editor = AXUIElementCreateApplication(2);
        document = AXUIElementCreateApplication(3);
        BOOL blocked = NO;
        editorAttributes = @{@"AXSelectedText": @" 你好\nWorld "};
        assert([readFocusedSelection(app, &blocked) isEqual:@" 你好\nWorld "]);

        editorAttributes = @{@"AXSelectedText": @"", @"AXSelectedTextRange": selectionRange(0)};
        assert(!readFocusedSelection(app, &blocked) && !blocked && rangeReads == 0);
        editorAttributes = @{@"AXSelectedText": @"", @"AXSelectedTextRange": selectionRange(4)};
        assert([readFocusedSelection(app, &blocked) isEqual:@"text"] && rangeReads == 1);

        editorAttributes = @{@"AXRole": @"AXGroup", @"AXParent": (__bridge id)document};
        documentAttributes = @{@"AXRole": @"AXWebArea", @"AXSelectedTextMarkerRange": @"markers"};
        assert([readFocusedSelection(app, &blocked) isEqual:@"text"] && rangeReads == 2);

        editorAttributes = @{@"AXSubrole": @"AXSecureTextField", @"AXParent": (__bridge id)document};
        assert(!readFocusedSelection(app, &blocked) && blocked && rangeReads == 2);
        blocked = NO;
        editorAttributes = @{@"AXProtectedContent": @YES, @"AXSelectedText": @"protected"};
        assert(!readFocusedSelection(app, &blocked) && blocked);
        CFRelease(document);
        CFRelease(editor);
        CFRelease(app);
        puts("Native selection tests passed.");
    }
}
