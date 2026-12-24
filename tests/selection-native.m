#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <assert.h>

// These AX handles only identify nodes in the fixture. No application is queried.
static AXUIElementRef app, editor, document, window, group;
static NSDictionary *appAttributes, *editorAttributes, *documentAttributes, *windowAttributes, *groupAttributes;
static int rangeReads;

static AXError readFixture(AXUIElementRef element, CFStringRef key, CFTypeRef *out) {
    assert(!CFEqual(key, kAXValueAttribute));
    if (CFEqual(key, kAXChildrenAttribute)) assert(element == window || element == group);
    NSDictionary *attributes = nil;
    if (element == app) attributes = appAttributes;
    if (element == editor) attributes = editorAttributes;
    if (element == document) attributes = documentAttributes;
    if (element == window) attributes = windowAttributes;
    if (element == group) attributes = groupAttributes;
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
        window = AXUIElementCreateApplication(4);
        group = AXUIElementCreateApplication(5);
        appAttributes = @{@"AXFocusedUIElement": (__bridge id)editor};
        BOOL blocked = NO;
        editorAttributes = @{@"AXSelectedText": @" 你好\nWorld "};
        assert([readFocusedSelection(app, NO, &blocked) isEqual:@" 你好\nWorld "]);

        editorAttributes = @{@"AXSelectedText": @"", @"AXSelectedTextRange": selectionRange(0)};
        assert(!readFocusedSelection(app, NO, &blocked) && !blocked && rangeReads == 0);
        editorAttributes = @{@"AXSelectedText": @"", @"AXSelectedTextRange": selectionRange(4)};
        assert([readFocusedSelection(app, NO, &blocked) isEqual:@"text"] && rangeReads == 1);

        editorAttributes = @{@"AXRole": @"AXGroup", @"AXParent": (__bridge id)document};
        documentAttributes = @{@"AXRole": @"AXWebArea", @"AXSelectedTextMarkerRange": @"markers"};
        assert([readFocusedSelection(app, NO, &blocked) isEqual:@"text"] && rangeReads == 2);

        editorAttributes = @{@"AXSubrole": @"AXSecureTextField", @"AXParent": (__bridge id)document};
        assert(!readFocusedSelection(app, NO, &blocked) && blocked && rangeReads == 2);
        blocked = NO;
        editorAttributes = @{@"AXProtectedContent": @YES, @"AXSelectedText": @"protected"};
        assert(!readFocusedSelection(app, NO, &blocked) && blocked);

        // Raycast may take focus while the T3 Code document retains its selection.
        blocked = NO;
        appAttributes = @{@"AXMainWindow": (__bridge id)window};
        windowAttributes = @{@"AXRole": @"AXWindow", @"AXChildren": @[(__bridge id)group]};
        groupAttributes = @{@"AXRole": @"AXGroup", @"AXChildren": @[(__bridge id)document]};
        assert(!readFocusedSelection(app, NO, &blocked));
        assert([readFocusedSelection(app, YES, &blocked) isEqual:@"text"]);
        documentAttributes = @{@"AXRole": @"AXWebArea", @"AXSelectedText": @""};
        assert(!readFocusedSelection(app, YES, &blocked));

        documentAttributes = @{@"AXRole": @"AXWebArea", @"AXSelectedText": @"selected"};
        appAttributes = @{@"AXWindows": @[(__bridge id)window]};
        assert([readFocusedSelection(app, YES, &blocked) isEqual:@"selected"]);
        appAttributes = @{@"AXWindows": @[(__bridge id)window, (__bridge id)window]};
        assert(!readFocusedSelection(app, YES, &blocked));
        appAttributes = @{@"AXFocusedWindow": (__bridge id)window};
        groupAttributes = @{@"AXRole": @"AXGroup", @"AXChildren": @[(__bridge id)document, (__bridge id)document]};
        assert(!readFocusedSelection(app, YES, &blocked));
        groupAttributes = @{@"AXRole": @"AXGroup", @"AXChildren": @[(__bridge id)group]};
        assert(!readFocusedSelection(app, YES, &blocked));

        // An existing focus always wins, even if the window reports other selected text.
        groupAttributes = @{@"AXRole": @"AXGroup", @"AXChildren": @[(__bridge id)document]};
        appAttributes = @{@"AXFocusedUIElement": (__bridge id)editor, @"AXMainWindow": (__bridge id)window};
        assert(!readFocusedSelection(app, YES, &blocked) && blocked);
        blocked = NO;
        editorAttributes = @{@"AXSelectedText": @"editor"};
        assert([readFocusedSelection(app, YES, &blocked) isEqual:@"editor"]);
        CFRelease(group);
        CFRelease(window);
        CFRelease(document);
        CFRelease(editor);
        CFRelease(app);
        puts("Native selection tests passed.");
    }
}
