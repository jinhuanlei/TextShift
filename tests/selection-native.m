#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <assert.h>

// These AX handles only identify nodes in the fixture. No application is queried.
static AXUIElementRef app, editor, document, window, group;
static NSDictionary *appAttributes, *editorAttributes, *documentAttributes, *windowAttributes, *groupAttributes;
static int rangeReads;
static AXUIElementRef menuBar, menuTop, menu, copyItem;
static NSDictionary *copyItemAttributes;
static NSPasteboard *board;
static int presses;
static void (^onCopy)(void);

static AXError readFixture(AXUIElementRef element, CFStringRef key, CFTypeRef *out) {
    assert(!CFEqual(key, kAXValueAttribute));
    if (CFEqual(key, kAXChildrenAttribute)) assert(element == window || element == group ||
        element == menuBar || element == menuTop || element == menu);
    NSDictionary *attributes = nil;
    if (element == app) attributes = appAttributes;
    if (element == editor) attributes = editorAttributes;
    if (element == document) attributes = documentAttributes;
    if (element == window) attributes = windowAttributes;
    if (element == group) attributes = groupAttributes;
    if (element == menuBar) attributes = @{@"AXChildren": @[(__bridge id)menuTop]};
    if (element == menuTop) attributes = @{@"AXChildren": @[(__bridge id)menu]};
    if (element == menu) attributes = @{@"AXChildren": @[(__bridge id)copyItem]};
    if (element == copyItem) attributes = copyItemAttributes;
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

static AXError pressFixture(AXUIElementRef element, CFStringRef action) {
    assert(element == copyItem && CFEqual(action, kAXPressAction));
    presses++;
    if (onCopy) onCopy();
    return kAXErrorSuccess;
}

#define AXUIElementPerformAction pressFixture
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

static void put(NSString *text, NSString *metadata) {
    [board clearContents];
    [board setString:text forType:NSPasteboardTypeString];
    if (metadata) [board setString:metadata forType:@"zed-metadata"];
}

static void testCopyFallback(void) {
    menuBar = AXUIElementCreateApplication(6);
    menuTop = AXUIElementCreateApplication(7);
    menu = AXUIElementCreateApplication(8);
    copyItem = AXUIElementCreateApplication(9);
    board = [NSPasteboard pasteboardWithUniqueName];

    // Only an app that hides its focused control may be asked to copy.
    windowAttributes = @{@"AXRole": @"AXWindow"};
    appAttributes = @{@"AXFocusedUIElement": (__bridge id)window, @"AXMenuBar": (__bridge id)menuBar};
    assert(hidesFocusedControl(app));
    editorAttributes = @{@"AXRole": @"AXTextArea", @"AXSelectedText": @""};
    appAttributes = @{@"AXFocusedUIElement": (__bridge id)editor, @"AXMenuBar": (__bridge id)menuBar};
    assert(!hidesFocusedControl(app));

    NSData *rich = [@"{\\rtf1\\ansi rich}" dataUsingEncoding:NSUTF8StringEncoding];
    put(@"mine", nil);
    [board setData:rich forType:NSPasteboardTypeRTF];
    void (^assertRestored)(void) = ^{
        assert([[board stringForType:NSPasteboardTypeString] isEqual:@"mine"]);
        assert([[board dataForType:NSPasteboardTypeRTF] isEqual:rich]);
        assert(![board dataForType:@"zed-metadata"]);
    };

    copyItemAttributes = @{@"AXMenuItemCmdChar": @"C", @"AXMenuItemCmdModifiers": @0, @"AXEnabled": @NO};
    assert(!selectionByCopy(app, board) && presses == 0);
    copyItemAttributes = @{@"AXMenuItemCmdChar": @"C", @"AXMenuItemCmdModifiers": @1, @"AXEnabled": @YES};
    assert(!selectionByCopy(app, board) && presses == 0);
    copyItemAttributes = @{@"AXMenuItemCmdChar": @"C", @"AXMenuItemCmdModifiers": @0, @"AXEnabled": @YES};

    onCopy = ^{ put(@"selected", @"[{\"len\":8,\"is_entire_line\":false}]"); };
    assert([selectionByCopy(app, board) isEqual:@"selected"] && presses == 1);
    assertRestored();
    onCopy = ^{ put(@"whole line\n", @"[{\"len\":11,\"is_entire_line\":true}]"); };
    assert(!selectionByCopy(app, board));
    assertRestored();
    onCopy = ^{
        put(@"file.txt", nil);
        [board setString:@"file:///file.txt" forType:NSPasteboardTypeFileURL];
    };
    assert(!selectionByCopy(app, board));
    assertRestored();
    // An unanswered Copy never returns the old clipboard as a selection.
    onCopy = nil;
    assert(!selectionByCopy(app, board));
    assertRestored();
    // An empty clipboard is empty again afterwards.
    [board clearContents];
    onCopy = ^{ put(@"selected", nil); };
    assert([selectionByCopy(app, board) isEqual:@"selected"] && !board.pasteboardItems.count);

    [board releaseGlobally];
    CFRelease(copyItem);
    CFRelease(menu);
    CFRelease(menuTop);
    CFRelease(menuBar);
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
        testCopyFallback();
        CFRelease(group);
        CFRelease(window);
        CFRelease(document);
        CFRelease(editor);
        CFRelease(app);
        puts("Native selection tests passed.");
    }
}
