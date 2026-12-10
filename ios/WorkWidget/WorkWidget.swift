import ActivityKit
import SwiftUI
import WidgetKit

@main
struct WorkWidget: Widget {
    private let accent = Color(red:0.85,green:0.47,blue:0.34)
    private func shortStatus(_ context: ActivityViewContext<WorkAttributes>) -> Text {
        Text(context.isStale ? "待同步" : context.state.shortTitle)
    }

    private func singleLine(_ value: String) -> some View {
        Text(verbatim:value.split(whereSeparator: \.isNewline).joined(separator:" "))
            .lineLimit(1).truncationMode(.middle).privacySensitive()
    }

    @ViewBuilder private func elapsed(_ start: Date) -> some View {
        // Reserve equal-width digits so a ticking second cannot move the label.
        Text(verbatim:"000:00").hidden().overlay(alignment:.trailing) {
            Text(timerInterval:start...Date.distantFuture,countsDown:false,showsHours:false)
                .multilineTextAlignment(.trailing).lineLimit(1).minimumScaleFactor(0.8)
        }
        .monospacedDigit()
        .accessibilityElement(children:.combine)
    }

    var body: some WidgetConfiguration {
        ActivityConfiguration(for:WorkAttributes.self) { context in
            HStack(alignment:.center,spacing:12) {
                WorkBuddy(context:context,size:34)
                VStack(alignment:.leading,spacing:3) {
                    singleLine(context.isStale ? "等待同步" : context.state.detail ?? context.state.phase.title)
                        .font(.headline)
                    singleLine(context.attributes.title).font(.subheadline).foregroundStyle(.secondary)
                }
                .frame(maxWidth:.infinity,alignment:.leading)
                if !context.isStale, let start = context.state.startedAt {
                    elapsed(start).font(.subheadline)
                }
            }
            .padding().widgetURL(context.attributes.url)
            .accessibilityElement(children:.combine)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.bottom) {
                    HStack(alignment:.center,spacing:8) {
                        WorkBuddy(context:context,size:26)
                        singleLine(context.isStale ? "等待同步" : context.state.detail ?? context.state.phase.title)
                            .font(.headline).frame(maxWidth:.infinity,alignment:.leading)
                        if !context.isStale, let start = context.state.startedAt {
                            elapsed(start).font(.subheadline.weight(.medium)).foregroundStyle(accent)
                        }
                    }
                    .padding(.horizontal,12).padding(.bottom,8)
                }
            } compactLeading: {
                HStack(alignment:.center,spacing:3) {
                    WorkBuddy(context:context,size:20)
                    if !context.isStale, context.state.startedAt != nil {
                        shortStatus(context).font(.caption2.weight(.semibold)).foregroundStyle(accent)
                            .lineLimit(1).minimumScaleFactor(0.85)
                    }
                }
            } compactTrailing: {
                if !context.isStale, let start = context.state.startedAt {
                    elapsed(start).font(.caption2.weight(.semibold)).foregroundStyle(accent)
                } else {
                    shortStatus(context).font(.caption2.weight(.semibold)).foregroundStyle(accent)
                        .lineLimit(1).minimumScaleFactor(0.85)
                }
            } minimal: {
                WorkBuddy(context:context,size:20)
            }
            .widgetURL(context.attributes.url).keylineTint(accent)
        }
    }
}

private struct WorkBuddy: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isLuminanceReduced) private var dimmed
    let context: ActivityViewContext<WorkAttributes>
    let size: CGFloat

    var body: some View {
        let moving = !reduceMotion && !dimmed && !context.isStale && context.state.phase.isWorking
        let step = moving ? context.state.stride : 0
        ZStack {
            Image(step == 0 ? "ClaudeBuddy" : "ClaudeBuddyStride")
                .resizable().interpolation(.none).scaledToFit()
                .frame(width:size,height:size * 0.72)
                .offset(x:step == 0 ? -0.5 : 0.5,y:step == 0 ? 1.5 : -2.5)
                .id(step)
                .transition(moving ? .asymmetric(insertion:.offset(y:-4),removal:.opacity) : .identity)
        }
        .frame(width:size,height:size)
        .animation(moving ? .spring(duration:0.45,bounce:0.4) : nil,value:step)
        .accessibilityLabel("Claude，" + (context.isStale ? "等待同步" : context.state.phase.title))
    }
}
